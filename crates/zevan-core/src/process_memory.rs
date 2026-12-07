//! 跨平台进程与进程树内存采样及轻量缓存

use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
    time::{Duration, Instant},
};

use parking_lot::Mutex;

const DEFAULT_SAMPLE_TTL: Duration = Duration::from_secs(3);
const DEFAULT_STALE_EVICT_AGE: Duration = Duration::from_secs(30);

struct CachedSample {
    // 采样时间戳
    sampled_at: Instant,
    // 采样结果字节数
    bytes: Option<u64>,
}

struct ProcessMemoryCache {
    // 命中缓存有效期
    ttl: Duration,
    // 过期条目清理阈值
    evict_after: Duration,
    // 按 PID 存储最近采样结果
    entries: Mutex<HashMap<u32, CachedSample>>,
}

impl ProcessMemoryCache {
    /// 创建带 TTL 与清理周期的进程内存采样缓存
    fn new(ttl: Duration, evict_after: Duration) -> Self {
        Self {
            ttl,
            evict_after,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// 读取缓存或执行采样并清理过期 PID 条目
    fn sample_with(
        &self,
        pid: u32,
        now: Instant,
        sampler: impl FnOnce(u32) -> Option<u64>,
    ) -> Option<u64> {
        if pid == 0 {
            return None;
        }
        {
            let guard = self.entries.lock();
            if let Some(entry) = guard.get(&pid)
                && now.saturating_duration_since(entry.sampled_at) < self.ttl
            {
                return entry.bytes;
            }
        }

        let sampled = sampler(pid);

        let mut guard = self.entries.lock();
        let evict_after = self.evict_after;
        guard.retain(|_, entry| now.saturating_duration_since(entry.sampled_at) < evict_after);
        guard.insert(
            pid,
            CachedSample {
                sampled_at: now,
                bytes: sampled,
            },
        );
        sampled
    }

    /// 使指定 PID 的缓存失效
    #[cfg(windows)]
    fn invalidate(&self, pid: u32) {
        self.entries.lock().remove(&pid);
    }
}

static MEMORY_CACHE: OnceLock<ProcessMemoryCache> = OnceLock::new();

/// 返回全局进程内存采样缓存实例
fn global_memory_cache() -> &'static ProcessMemoryCache {
    MEMORY_CACHE
        .get_or_init(|| ProcessMemoryCache::new(DEFAULT_SAMPLE_TTL, DEFAULT_STALE_EVICT_AGE))
}

/// 进程树查询句柄，Windows 下持有只读 JobObject 句柄
#[derive(Debug)]
pub(crate) struct ProcessTreeHandle {
    #[cfg(windows)]
    inner: win_mem::QueryJobObject,
}

/// 待聚合内存的进程树目标描述
#[derive(Clone, Copy)]
pub(crate) struct ProcessTreeTarget<'a> {
    pub root_pid: Option<u32>,
    pub job: Option<&'a ProcessTreeHandle>,
}

/// Windows 子进程启动后挂载只读 JobObject 的包装器
#[cfg(windows)]
#[derive(Debug)]
pub(crate) struct JobMemoryObserver {
    slot: std::sync::Arc<Mutex<Option<std::sync::Arc<ProcessTreeHandle>>>>,
}

#[cfg(windows)]
impl JobMemoryObserver {
    /// 创建只读 JobObject 观察器与结果接收槽
    pub(crate) fn new_pair() -> (
        Self,
        std::sync::Arc<Mutex<Option<std::sync::Arc<ProcessTreeHandle>>>>,
    ) {
        let slot = std::sync::Arc::new(Mutex::new(None));
        (Self { slot: slot.clone() }, slot)
    }
}

#[cfg(windows)]
impl process_wrap::tokio::CommandWrapper for JobMemoryObserver {
    fn post_spawn(
        &mut self,
        _command: &mut tokio::process::Command,
        child: &mut tokio::process::Child,
        _core: &process_wrap::tokio::CommandWrap,
    ) -> std::io::Result<()> {
        if let Some(raw) = child.raw_handle()
            && let Some(job) = win_mem::attach_query_job_object(raw)
        {
            *self.slot.lock() = Some(std::sync::Arc::new(ProcessTreeHandle { inner: job }));
        }
        Ok(())
    }
}

/// 读取指定进程内存字节数并走 3 秒 TTL 缓存
pub(crate) fn sample_process_memory_bytes(pid: u32) -> Option<u64> {
    global_memory_cache().sample_with(pid, Instant::now(), sample_process_memory_bytes_uncached)
}

/// 绕过缓存直接采样指定进程内存字节数
pub(crate) fn sample_process_memory_bytes_uncached(pid: u32) -> Option<u64> {
    if pid == 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        sample_linux_memory_bytes(pid)
    }
    #[cfg(windows)]
    {
        win_mem::sample_windows_private_working_set(pid)
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = pid;
        None
    }
}

/// 进程父子索引与活跃进程集合
#[cfg(any(windows, target_os = "linux"))]
type ProcessTreeIndex = (HashMap<u32, Vec<u32>>, HashSet<u32>);

/// 单次进程快照复用的批量进程树内存采样器
pub(crate) struct ProcessTreeSampler {
    #[cfg(any(windows, target_os = "linux"))]
    tree_snapshot: std::cell::OnceCell<ProcessTreeIndex>,
}

impl ProcessTreeSampler {
    /// 创建可按需缓存一次系统进程快照的采样器
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(any(windows, target_os = "linux"))]
            tree_snapshot: std::cell::OnceCell::new(),
        }
    }

    /// 采样单个进程的独占工作集内存字节数
    pub(crate) fn sample_pid(&self, pid: u32) -> Option<u64> {
        sample_process_memory_bytes(pid)
    }

    /// 聚合单棵进程树的内存占用字节数
    pub(crate) fn sample_tree(
        &self,
        root_pid: Option<u32>,
        job: Option<&ProcessTreeHandle>,
    ) -> Option<u64> {
        self.sample_trees(&[ProcessTreeTarget { root_pid, job }])
    }

    /// 聚合多棵进程树去重后的总内存占用字节数
    pub(crate) fn sample_trees(&self, targets: &[ProcessTreeTarget<'_>]) -> Option<u64> {
        let pids = self.collect_unique_tree_pids(targets);
        sum_memory_for_pids(&pids, sample_process_memory_bytes)
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn snapshot(&self) -> &ProcessTreeIndex {
        self.tree_snapshot.get_or_init(|| {
            #[cfg(windows)]
            {
                win_mem::capture_process_tree_snapshot()
            }
            #[cfg(target_os = "linux")]
            {
                capture_linux_process_tree_snapshot()
            }
        })
    }

    fn collect_unique_tree_pids(&self, targets: &[ProcessTreeTarget<'_>]) -> HashSet<u32> {
        let mut pids = HashSet::new();
        if targets.is_empty() {
            return pids;
        }

        #[cfg(windows)]
        {
            let mut fallback_roots = Vec::new();
            for target in targets {
                let mut got_from_job = false;
                if let Some(handle) = target.job
                    && let Some(job_pids) = handle.inner.list_pids()
                    && !job_pids.is_empty()
                {
                    pids.extend(job_pids.into_iter().filter(|&p| p != 0));
                    got_from_job = true;
                }
                if !got_from_job && let Some(root) = target.root_pid.filter(|&p| p != 0) {
                    fallback_roots.push(root);
                }
            }
            if !fallback_roots.is_empty() {
                let (children, alive) = self.snapshot();
                if alive.is_empty() {
                    pids.extend(fallback_roots);
                } else {
                    pids.extend(bfs_descendant_pids(&fallback_roots, children, alive));
                }
            }
        }

        #[cfg(target_os = "linux")]
        {
            let roots: Vec<u32> = targets
                .iter()
                .filter_map(|t| {
                    let _ = t.job;
                    t.root_pid.filter(|&p| p != 0)
                })
                .collect();
            if !roots.is_empty() {
                let (children, alive) = self.snapshot();
                if alive.is_empty() {
                    pids.extend(roots);
                } else {
                    pids.extend(bfs_descendant_pids(&roots, children, alive));
                }
            }
        }

        #[cfg(not(any(windows, target_os = "linux")))]
        {
            for target in targets {
                let _ = target.job;
                if let Some(root) = target.root_pid.filter(|&p| p != 0) {
                    pids.insert(root);
                }
            }
        }

        pids
    }
}

/// 聚合单棵进程树的内存占用字节数
pub(crate) fn sample_process_tree_memory_bytes(
    root_pid: Option<u32>,
    job: Option<&ProcessTreeHandle>,
) -> Option<u64> {
    ProcessTreeSampler::new().sample_tree(root_pid, job)
}

/// 聚合多棵进程树去重后的总内存占用字节数
pub(crate) fn sample_process_trees_memory_bytes(targets: &[ProcessTreeTarget<'_>]) -> Option<u64> {
    ProcessTreeSampler::new().sample_trees(targets)
}

/// 单进程树目标元组类型
pub(crate) type ProcessTreeEntry = (Option<u32>, Option<std::sync::Arc<ProcessTreeHandle>>);

/// 服务级内存映射表
pub(crate) type ServiceMemoryMap = HashMap<(String, String), Option<u64>>;

/// 托管本地进程采样目标
pub(crate) type ManagedLocalMemoryTarget = (
    String,
    String,
    Option<u32>,
    Option<std::sync::Arc<ProcessTreeHandle>>,
);

/// STDIO 进程树分组映射表
pub(crate) type StdioMemoryMap = HashMap<(String, String), Vec<ProcessTreeEntry>>;

/// 在单次系统快照内批量采样主进程、托管进程与 STDIO 实例组内存
pub(crate) fn sample_memory_batch(
    self_pid: u32,
    mut mem_map: ServiceMemoryMap,
    managed_local: Vec<ManagedLocalMemoryTarget>,
    grouped_stdio: StdioMemoryMap,
) -> (Option<u64>, ServiceMemoryMap) {
    let sampler = ProcessTreeSampler::new();
    let self_mem = sampler.sample_pid(self_pid);
    for (scope, name, pid, tree) in managed_local {
        mem_map.insert((scope, name), sampler.sample_tree(pid, tree.as_deref()));
    }
    for (svc_key, entries) in grouped_stdio {
        let targets: Vec<ProcessTreeTarget<'_>> = entries
            .iter()
            .map(|(pid, tree)| ProcessTreeTarget {
                root_pid: *pid,
                job: tree.as_deref(),
            })
            .collect();
        mem_map.insert(svc_key, sampler.sample_trees(&targets));
    }
    (self_mem, mem_map)
}

/// 按去重后的 PID 集合累加内存采样字节数
fn sum_memory_for_pids(
    pids: &HashSet<u32>,
    mut sampler: impl FnMut(u32) -> Option<u64>,
) -> Option<u64> {
    let mut total = 0u64;
    let mut sampled_any = false;
    for &pid in pids {
        if let Some(bytes) = sampler(pid) {
            total = total.saturating_add(bytes);
            sampled_any = true;
        }
    }
    sampled_any.then_some(total)
}

/// 提示操作系统回收当前进程闲置工作集物理页
pub fn trim_current_process_working_set() -> bool {
    #[cfg(windows)]
    {
        let ok = win_mem::empty_current_process_working_set();
        global_memory_cache().invalidate(std::process::id());
        ok
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 从父子关系映射广度优先收集根进程及全部后代 PID
#[cfg(any(windows, target_os = "linux", test))]
fn bfs_descendant_pids(
    roots: &[u32],
    children_by_parent: &HashMap<u32, Vec<u32>>,
    alive_pids: &HashSet<u32>,
) -> Vec<u32> {
    let mut visited = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    for &root in roots {
        if root != 0 && visited.insert(root) {
            queue.push_back(root);
        }
    }
    let mut out = Vec::new();
    while let Some(pid) = queue.pop_front() {
        if alive_pids.contains(&pid) {
            out.push(pid);
        }
        if let Some(children) = children_by_parent.get(&pid) {
            for &child in children {
                if child != 0 && visited.insert(child) {
                    queue.push_back(child);
                }
            }
        }
    }
    out
}

/// 解析 Linux `/proc/<pid>/status` 文本，优先取 `RssAnon` 并回退 `VmRSS`
#[cfg(any(target_os = "linux", test))]
fn parse_linux_status_memory_bytes(content: &str) -> Option<u64> {
    let mut rss_anon = None;
    let mut vm_rss = None;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("RssAnon:") {
            rss_anon = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb.saturating_mul(1024));
        } else if let Some(rest) = line.strip_prefix("VmRSS:") {
            vm_rss = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb.saturating_mul(1024));
        }
    }
    rss_anon.filter(|&b| b > 0).or(vm_rss)
}

#[cfg(target_os = "linux")]
fn sample_linux_memory_bytes(pid: u32) -> Option<u64> {
    let content = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    parse_linux_status_memory_bytes(&content)
}

#[cfg(target_os = "linux")]
fn capture_linux_process_tree_snapshot() -> (HashMap<u32, Vec<u32>>, HashSet<u32>) {
    let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut alive_pids = HashSet::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return (children_by_parent, alive_pids);
    };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        alive_pids.insert(pid);
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        if let Some(rparen) = stat.rfind(')') {
            let mut fields = stat[rparen + 1..].split_whitespace();
            let _state = fields.next();
            if let Some(ppid) = fields.next().and_then(|s| s.parse::<u32>().ok()) {
                children_by_parent.entry(ppid).or_default().push(pid);
            }
        }
    }
    (children_by_parent, alive_pids)
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win_mem {
    use std::{
        collections::{HashMap, HashSet},
        ffi::c_void,
        mem::{offset_of, size_of},
    };
    use windows::Win32::{
        Foundation::{CloseHandle, ERROR_MORE_DATA, GetLastError, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOBOBJECT_BASIC_PROCESS_ID_LIST,
                JobObjectBasicProcessIdList, QueryInformationJobObject,
            },
            ProcessStatus::{
                K32EmptyWorkingSet, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
                PROCESS_MEMORY_COUNTERS_EX, PROCESS_MEMORY_COUNTERS_EX2,
            },
            Threading::{GetCurrentProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };

    /// 只读查询用 JobObject 句柄守卫，释放时不终止关联进程
    #[derive(Debug)]
    pub(super) struct QueryJobObject {
        raw: usize,
    }

    impl QueryJobObject {
        fn as_handle(&self) -> HANDLE {
            HANDLE(self.raw as *mut c_void)
        }

        /// 查询当前 JobObject 内所有活跃进程 ID
        pub(super) fn list_pids(&self) -> Option<Vec<u32>> {
            let header_size = offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
            let mut capacity: usize = 32;
            for _ in 0..4 {
                let total_bytes = header_size + capacity * size_of::<usize>();
                let word_count = total_bytes.div_ceil(size_of::<usize>());
                let mut buf = vec![0usize; word_count];
                let buf_bytes = (buf.len() * size_of::<usize>()) as u32;
                let mut returned = 0u32;
                // SAFETY: `buf` is aligned to `usize` and sized to `buf_bytes` for `JobObjectBasicProcessIdList`.
                let res = unsafe {
                    QueryInformationJobObject(
                        Some(self.as_handle()),
                        JobObjectBasicProcessIdList,
                        buf.as_mut_ptr().cast(),
                        buf_bytes,
                        Some(&mut returned),
                    )
                };
                match res {
                    Ok(()) => {
                        // SAFETY: `QueryInformationJobObject` initialized the header and `NumberOfProcessIdsInList` entries.
                        let list =
                            unsafe { &*(buf.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()) };
                        let count = (list.NumberOfProcessIdsInList as usize).min(capacity);
                        let slice_ptr = std::ptr::addr_of!(list.ProcessIdList).cast::<usize>();
                        // SAFETY: `count <= capacity` entries lie within `buf`.
                        let raw_ids = unsafe { std::slice::from_raw_parts(slice_ptr, count) };
                        return Some(
                            raw_ids
                                .iter()
                                .filter_map(|&id| u32::try_from(id).ok().filter(|&p| p != 0))
                                .collect(),
                        );
                    }
                    Err(_) => {
                        // SAFETY: `GetLastError` reads thread-local Win32 error code immediately after failure.
                        if unsafe { GetLastError() } == ERROR_MORE_DATA {
                            capacity = capacity.saturating_mul(2);
                            continue;
                        }
                        return None;
                    }
                }
            }
            None
        }
    }

    impl Drop for QueryJobObject {
        fn drop(&mut self) {
            if self.raw != 0 {
                // SAFETY: `self.raw` is an owned Win32 JobObject handle created by `CreateJobObjectW`.
                let _ = unsafe { CloseHandle(self.as_handle()) };
            }
        }
    }

    /// 创建只读 JobObject 并将目标子进程关联其中
    pub(super) fn attach_query_job_object(proc_raw_handle: *mut c_void) -> Option<QueryJobObject> {
        if proc_raw_handle.is_null() {
            return None;
        }
        // SAFETY: `CreateJobObjectW(None, None)` creates an unnamed JobObject without kill-on-close limits.
        let job_handle = unsafe { CreateJobObjectW(None, None) }.ok()?;
        let guard = QueryJobObject {
            raw: job_handle.0 as usize,
        };
        // SAFETY: `job_handle` is valid and `proc_raw_handle` is a borrowed child process handle during post_spawn.
        unsafe { AssignProcessToJobObject(job_handle, HANDLE(proc_raw_handle)) }.ok()?;
        Some(guard)
    }

    /// 经 Toolhelp32 快照捕获全系统进程父子拓扑与存活 PID 集合
    pub(super) fn capture_process_tree_snapshot() -> (HashMap<u32, Vec<u32>>, HashSet<u32>) {
        let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut alive_pids = HashSet::new();
        // SAFETY: `CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)` takes a read-only process snapshot.
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return (children_by_parent, alive_pids);
        };
        if snapshot == INVALID_HANDLE_VALUE {
            return (children_by_parent, alive_pids);
        }

        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };

        // SAFETY: `entry.dwSize` matches `PROCESSENTRY32W` and `snapshot` is a valid Toolhelp handle.
        if unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok() {
            loop {
                let pid = entry.th32ProcessID;
                let ppid = entry.th32ParentProcessID;
                if pid != 0 {
                    alive_pids.insert(pid);
                    children_by_parent.entry(ppid).or_default().push(pid);
                }
                // SAFETY: Iterate subsequent entries in `snapshot` with valid `entry`.
                if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
                    break;
                }
            }
        }
        // SAFETY: `snapshot` is closed once after enumeration completes.
        let _ = unsafe { CloseHandle(snapshot) };
        (children_by_parent, alive_pids)
    }

    #[cfg(test)]
    pub(super) fn collect_descendant_pids(roots: &[u32]) -> Vec<u32> {
        let (children, alive) = capture_process_tree_snapshot();
        if alive.is_empty() {
            return roots.iter().copied().filter(|&p| p != 0).collect();
        }
        super::bfs_descendant_pids(roots, &children, &alive)
    }

    /// 按 `EX2 -> EX -> 基础` 顺序查询进程专用工作集字节数
    fn query_handle_private_working_set(handle: HANDLE) -> Option<u64> {
        let cb2 = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let mut counters_ex2 = PROCESS_MEMORY_COUNTERS_EX2 {
            cb: cb2,
            ..Default::default()
        };
        // SAFETY: `PROCESS_MEMORY_COUNTERS_EX2` is `#[repr(C)]` with `PROCESS_MEMORY_COUNTERS`
        // as its prefix, and `cb` is set to the exact struct size expected by Win32.
        let ok_ex2 = unsafe {
            K32GetProcessMemoryInfo(
                handle,
                (&mut counters_ex2 as *mut PROCESS_MEMORY_COUNTERS_EX2).cast(),
                cb2,
            )
        };
        if ok_ex2.as_bool() {
            if counters_ex2.PrivateWorkingSetSize > 0 {
                return Some(counters_ex2.PrivateWorkingSetSize as u64);
            }
            if counters_ex2.PrivateUsage > 0 {
                return Some(counters_ex2.PrivateUsage as u64);
            }
            return Some(counters_ex2.WorkingSetSize as u64);
        }

        let cb_ex = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let mut counters_ex = PROCESS_MEMORY_COUNTERS_EX {
            cb: cb_ex,
            ..Default::default()
        };
        // SAFETY: `PROCESS_MEMORY_COUNTERS_EX` is `#[repr(C)]` with `PROCESS_MEMORY_COUNTERS`
        // as its prefix, and `cb` matches the buffer length.
        let ok_ex = unsafe {
            K32GetProcessMemoryInfo(
                handle,
                (&mut counters_ex as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
                cb_ex,
            )
        };
        if ok_ex.as_bool() {
            let bytes = if counters_ex.PrivateUsage > 0 {
                counters_ex.PrivateUsage
            } else {
                counters_ex.WorkingSetSize
            };
            return Some(bytes as u64);
        }

        let cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let mut counters = PROCESS_MEMORY_COUNTERS {
            cb,
            ..Default::default()
        };
        // SAFETY: `counters` is a valid stack-allocated `PROCESS_MEMORY_COUNTERS` of size `cb`.
        let ok = unsafe { K32GetProcessMemoryInfo(handle, &mut counters, cb) };
        ok.as_bool().then_some(counters.WorkingSetSize as u64)
    }

    /// 采样 Windows 指定进程专用工作集字节数
    pub(super) fn sample_windows_private_working_set(pid: u32) -> Option<u64> {
        if pid == std::process::id() {
            // SAFETY: `GetCurrentProcess` returns a pseudo-handle that must not be closed.
            let current = unsafe { GetCurrentProcess() };
            return query_handle_private_working_set(current);
        }

        // SAFETY: `OpenProcess` with `PROCESS_QUERY_LIMITED_INFORMATION` opens a read-only handle
        // for `pid`.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let sampled = query_handle_private_working_set(handle);
        // SAFETY: `handle` was returned by `OpenProcess` above and is closed once here.
        let _ = unsafe { CloseHandle(handle) };
        sampled
    }

    /// 提示 Windows 回收当前进程闲置工作集物理页
    pub(super) fn empty_current_process_working_set() -> bool {
        // SAFETY: `GetCurrentProcess` returns a valid pseudo-handle accepted by `K32EmptyWorkingSet`.
        unsafe { K32EmptyWorkingSet(GetCurrentProcess()).as_bool() }
    }

    #[cfg(test)]
    pub(super) fn sample_current_total_working_set() -> Option<u64> {
        let cb = size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let mut counters = PROCESS_MEMORY_COUNTERS {
            cb,
            ..Default::default()
        };
        // SAFETY: `GetCurrentProcess` pseudo-handle and stack buffer of size `cb`.
        let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, cb) };
        ok.as_bool().then_some(counters.WorkingSetSize as u64)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, HashSet},
        sync::atomic::{AtomicUsize, Ordering},
        time::{Duration, Instant},
    };

    #[cfg(windows)]
    use super::trim_current_process_working_set;
    use super::{
        ProcessMemoryCache, bfs_descendant_pids, parse_linux_status_memory_bytes,
        sample_process_memory_bytes, sample_process_memory_bytes_uncached, sum_memory_for_pids,
    };

    #[test]
    fn sample_current_process_memory_bytes_returns_positive_on_supported_os() {
        assert_eq!(sample_process_memory_bytes(0), None);
        assert_eq!(sample_process_memory_bytes_uncached(0), None);
        #[cfg(any(target_os = "linux", windows))]
        {
            let mem = sample_process_memory_bytes_uncached(std::process::id());
            assert!(
                mem.is_some_and(|b| b > 0),
                "expected positive memory sample for current process, got {mem:?}"
            );
        }
        #[cfg(windows)]
        {
            let private_ws = sample_process_memory_bytes_uncached(std::process::id())
                .expect("private working set sample");
            let total_ws =
                super::win_mem::sample_current_total_working_set().expect("total working set");
            assert!(
                private_ws <= total_ws,
                "expected private working set ({private_ws}) <= total working set ({total_ws})"
            );

            // 校验跨进程句柄路径（OpenProcess + K32GetProcessMemoryInfo EX2）在 Windows 正常采样
            let mut child = std::process::Command::new("cmd")
                .args(["/C", "ping -n 3 127.0.0.1 >nul"])
                .spawn()
                .expect("spawn child process");
            let child_mem = sample_process_memory_bytes_uncached(child.id());
            let _ = child.kill();
            let _ = child.wait();
            assert!(
                child_mem.is_some_and(|b| b > 0),
                "expected positive memory sample for child process, got {child_mem:?}"
            );

            assert!(trim_current_process_working_set());
        }
    }

    #[test]
    fn descendant_bfs_and_multi_pid_sum_cover_grandchildren_and_dedup() {
        let mut children = HashMap::new();
        children.insert(100, vec![200, 201]);
        children.insert(200, vec![300]);
        children.insert(400, vec![401]);
        let alive: HashSet<u32> = [100, 200, 201, 300, 400, 401].into_iter().collect();

        let tree = bfs_descendant_pids(&[100, 200, 400], &children, &alive);
        let uniq: HashSet<u32> = tree.into_iter().collect();
        assert_eq!(uniq, alive);

        let summed = sum_memory_for_pids(&uniq, |pid| Some(u64::from(pid) * 1024));
        assert_eq!(summed, Some((100 + 200 + 201 + 300 + 400 + 401) * 1024));
        assert_eq!(sum_memory_for_pids(&HashSet::new(), |_| Some(1024)), None);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_job_object_and_tree_sampling_aggregate_cmd_grandchild_memory() {
        use process_wrap::tokio::{CommandWrap, CreationFlags, JobObject, KillOnDrop};
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;

        // 构造真实 `.cmd` 包装脚本派生常驻 node 孙进程，验证 JobObject 与快照均计入孙进程内存
        let dir = tempfile::tempdir().expect("tempdir");
        let shim_path = dir.path().join("child-worker.cmd");
        std::fs::write(
            &shim_path,
            "@echo off\r\nnode -e \"const b = Buffer.alloc(6 * 1024 * 1024, 1); setInterval(() => b[0]++, 500)\"\r\n",
        )
        .expect("write cmd shim");
        let cmd = crate::managed::build_platform_tokio_command(&shim_path, &[]).expect("build cmd");
        let (observer, job_slot) = super::JobMemoryObserver::new_pair();
        let mut wrap = CommandWrap::from(cmd);
        wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
        wrap.wrap(observer);
        wrap.wrap(JobObject);
        wrap.wrap(KillOnDrop);

        let mut child = wrap.spawn().expect("spawn wrapped cmd tree");
        let root_pid = child.id().expect("root pid");
        let job_handle = job_slot.lock().clone();

        // 等待 cmd 派生出 node 子进程
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut tree_pids = Vec::new();
        while Instant::now() < deadline {
            tree_pids = job_handle
                .as_ref()
                .and_then(|j| j.inner.list_pids())
                .unwrap_or_else(|| super::win_mem::collect_descendant_pids(&[root_pid]));
            if tree_pids.len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            tree_pids.len() >= 2,
            "expected cmd + node child in process tree, got {tree_pids:?}"
        );

        let root_only = sample_process_memory_bytes_uncached(root_pid).unwrap_or(0);
        let via_job =
            super::sample_process_tree_memory_bytes(Some(root_pid), job_handle.as_deref())
                .expect("tree memory via job");
        let via_snapshot =
            super::sample_process_tree_memory_bytes(Some(root_pid), None).expect("tree snapshot");
        assert!(
            via_job > root_only,
            "job tree memory ({via_job}) must exceed cmd root alone ({root_only})"
        );
        assert!(
            via_snapshot > root_only,
            "snapshot tree memory ({via_snapshot}) must exceed cmd root alone ({root_only})"
        );

        // 启动第二个同上游实例，验证多实例聚合累加且重复目标自动去重
        let mut cmd2 = tokio::process::Command::new("node");
        cmd2.args([
            "-e",
            "const b = Buffer.alloc(6 * 1024 * 1024, 2); setInterval(() => b[0]++, 500)",
        ]);
        let (observer2, job_slot2) = super::JobMemoryObserver::new_pair();
        let mut wrap2 = CommandWrap::from(cmd2);
        wrap2.wrap(CreationFlags(CREATE_NO_WINDOW));
        wrap2.wrap(observer2);
        wrap2.wrap(JobObject);
        wrap2.wrap(KillOnDrop);
        let mut child2 = wrap2.spawn().expect("spawn second instance");
        let pid2 = child2.id().expect("second pid");
        let job2 = job_slot2.lock().clone();
        tokio::time::sleep(Duration::from_millis(200)).await;

        let single2 = super::sample_process_tree_memory_bytes(Some(pid2), job2.as_deref())
            .expect("second tree memory");
        let combined = super::sample_process_trees_memory_bytes(&[
            super::ProcessTreeTarget {
                root_pid: Some(root_pid),
                job: job_handle.as_deref(),
            },
            super::ProcessTreeTarget {
                root_pid: Some(pid2),
                job: job2.as_deref(),
            },
            super::ProcessTreeTarget {
                root_pid: Some(pid2),
                job: job2.as_deref(),
            },
        ])
        .expect("combined multi-instance memory");
        assert!(
            combined
                >= via_job
                    .saturating_add(single2)
                    .saturating_sub(2 * 1024 * 1024)
                && combined > via_job
                && combined > single2,
            "combined ({combined}) should aggregate both instances ({via_job} + {single2}) without double-counting duplicates"
        );

        let _ = std::pin::Pin::from(child2.kill()).await;
        let _ = std::pin::Pin::from(child.kill()).await;
    }

    #[test]
    fn ttl_cache_reuses_fresh_entries_refreshes_expired_and_evicts_stale_pids() {
        let cache = ProcessMemoryCache::new(Duration::from_secs(3), Duration::from_secs(30));
        let t0 = Instant::now();
        let calls = AtomicUsize::new(0);

        let first = cache.sample_with(101, t0, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some(42 * 1024 * 1024)
        });
        assert_eq!(first, Some(42 * 1024 * 1024));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // TTL 内命中缓存，不重复触发系统调用
        let cached = cache.sample_with(101, t0 + Duration::from_secs(2), |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some(99 * 1024 * 1024)
        });
        assert_eq!(cached, Some(42 * 1024 * 1024));
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // 超过 TTL 后重新采样
        let refreshed = cache.sample_with(101, t0 + Duration::from_secs(3), |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some(64 * 1024 * 1024)
        });
        assert_eq!(refreshed, Some(64 * 1024 * 1024));
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // 超过 30 秒后旧 PID 条目在下次采样时被清理
        let other = cache.sample_with(202, t0 + Duration::from_secs(35), |_| Some(16 * 1024));
        assert_eq!(other, Some(16 * 1024));
        let map = cache.entries.lock();
        assert!(!map.contains_key(&101));
        assert!(map.contains_key(&202));
    }

    #[test]
    fn parse_linux_status_prefers_rss_anon_and_falls_back_to_vm_rss() {
        let with_anon = "Name:\tnode\nVmRSS:\t   102400 kB\nRssAnon:\t    48000 kB\n";
        assert_eq!(
            parse_linux_status_memory_bytes(with_anon),
            Some(48_000 * 1024)
        );

        let vm_rss_only = "Name:\tnode\nVmRSS:\t    64000 kB\n";
        assert_eq!(
            parse_linux_status_memory_bytes(vm_rss_only),
            Some(64_000 * 1024)
        );

        let zero_anon = "RssAnon:\t0 kB\nVmRSS:\t 32000 kB\n";
        assert_eq!(
            parse_linux_status_memory_bytes(zero_anon),
            Some(32_000 * 1024)
        );

        assert_eq!(parse_linux_status_memory_bytes("Name:\tempty\n"), None);
    }
}

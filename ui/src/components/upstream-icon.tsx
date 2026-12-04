import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import {
  BookmarkSimple,
  BookOpen,
  Browser,
  Bug,
  CalendarBlank,
  Camera,
  ChartBar,
  ChatText,
  CheckSquare,
  Cloud,
  Code,
  Cpu,
  Cube,
  Database,
  EnvelopeSimple,
  FileText,
  FolderSimple,
  GitBranch,
  Globe,
  Image,
  Key,
  Lightning,
  MagnifyingGlass,
  Microphone,
  PencilSimple,
  type Icon as PhosphorIcon,
  Plus,
  Shapes,
  Sparkle,
  Table,
  TerminalWindow,
  Users,
  VideoCamera,
  Wrench,
  X,
} from '@phosphor-icons/react';
import {
  forwardRef,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Tooltip } from '@/components/motion/tooltip';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/overlays';
import { type DismissReason, useDismiss } from '@/lib/hooks/use-dismiss';
import {
  DEFAULT_UPSTREAM_ICON_ID,
  normalizeUpstreamIconValue,
  validateUpstreamIconSlug,
} from '@/lib/upstream-json';
import { cn } from '@/lib/utils';

export { DEFAULT_UPSTREAM_ICON_ID, normalizeUpstreamIconValue, validateUpstreamIconSlug };

export type UpstreamIconCategory = 'ai' | 'dev' | 'media' | 'work';

export type UpstreamIconSize = 'xs' | 'sm' | 'md' | 'lg';

export interface UpstreamIconCategoryMeta {
  // 分类标识
  id: UpstreamIconCategory;
  // 分类名称
  label: string;
}

export interface UpstreamIconMeta {
  // 图标唯一标识
  id: string;
  // 图标中文名称
  name: string;
  // 所属分类标识
  category: UpstreamIconCategory;
  // 所属分类名称
  categoryLabel: string;
  // 中英文检索词列表
  keywords: readonly string[];
  // Phosphor 矢量组件，默认协议桥接为空
  phosphor?: PhosphorIcon;
}

export const UPSTREAM_ICON_CATEGORIES: readonly UpstreamIconCategoryMeta[] = [
  { id: 'ai', label: '基础与 AI' },
  { id: 'dev', label: '开发运维' },
  { id: 'media', label: '内容媒体' },
  { id: 'work', label: '办公协作' },
] as const;

export const UPSTREAM_ICON_CATALOG: readonly UpstreamIconMeta[] = [
  // 基础与 AI
  {
    id: 'bridge',
    name: '协议桥接',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: [
      'bridge',
      'protocol-bridge',
      'mcp',
      'protocol',
      'default',
      'connect',
      'link',
      '默认',
      '协议',
      '桥接',
      '连接',
      '网关',
    ],
  },
  {
    id: 'spark',
    name: '智能火花',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['spark', 'sparkle', 'ai', 'llm', 'agent', '智能', '火花', '助手'],
    phosphor: Sparkle,
  },
  {
    id: 'cpu',
    name: '模型引擎',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['cpu', 'chip', 'model', 'engine', 'compute', '模型', '引擎', '算力', '芯片'],
    phosphor: Cpu,
  },
  {
    id: 'search',
    name: '语义检索',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['search', 'rag', 'query', 'vector', 'find', '搜索', '语义', '检索', '查询'],
    phosphor: MagnifyingGlass,
  },
  {
    id: 'globe',
    name: '网络抓取',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['globe', 'web', 'fetch', 'http', 'crawl', 'scrape', '网络', '网页', '抓取', '联网'],
    phosphor: Globe,
  },
  {
    id: 'bookmark',
    name: '知识记忆',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['bookmark', 'memory', 'knowledge', 'context', 'viking', '知识', '记忆', '书签'],
    phosphor: BookmarkSimple,
  },
  {
    id: 'key',
    name: '密钥鉴权',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['key', 'auth', 'token', 'secret', 'oauth', '密钥', '鉴权', '令牌', '安全'],
    phosphor: Key,
  },
  {
    id: 'bolt',
    name: '触发自动化',
    category: 'ai',
    categoryLabel: '基础与 AI',
    keywords: ['bolt', 'lightning', 'trigger', 'automation', 'webhook', '触发', '闪电', '自动化'],
    phosphor: Lightning,
  },
  // 开发运维
  {
    id: 'db',
    name: '数据库',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['db', 'database', 'sql', 'postgres', 'mysql', 'sqlite', 'redis', '数据库', '存储'],
    phosphor: Database,
  },
  {
    id: 'code',
    name: '代码仓库',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['code', 'repo', 'github', 'gitlab', 'source', '代码', '仓库', '编程', '源码'],
    phosphor: Code,
  },
  {
    id: 'terminal',
    name: '终端命令',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['terminal', 'shell', 'cli', 'bash', 'cmd', 'stdio', '终端', '命令', '脚本'],
    phosphor: TerminalWindow,
  },
  {
    id: 'git',
    name: 'Git 分支',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['git', 'branch', 'commit', 'pr', 'merge', '分支', '版本'],
    phosphor: GitBranch,
  },
  {
    id: 'box',
    name: '容器服务',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['box', 'cube', 'docker', 'container', 'package', 'sandbox', '容器', '沙箱', '服务'],
    phosphor: Cube,
  },
  {
    id: 'cloud',
    name: '云端接口',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: [
      'cloud',
      'api',
      'serverless',
      'cloudflare',
      'aws',
      'remote',
      '云端',
      '云服务',
      '接口',
    ],
    phosphor: Cloud,
  },
  {
    id: 'bug',
    name: '测试排障',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['bug', 'debug', 'test', 'qa', 'error', 'sentry', '测试', '排障', '调试'],
    phosphor: Bug,
  },
  {
    id: 'wrench',
    name: '运维工具',
    category: 'dev',
    categoryLabel: '开发运维',
    keywords: ['wrench', 'ops', 'devops', 'tool', 'config', 'build', '运维', '工具', '构建'],
    phosphor: Wrench,
  },
  // 内容媒体
  {
    id: 'image',
    name: '图像处理',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['image', 'photo', 'picture', 'svg', 'png', '图像', '图片', '画图'],
    phosphor: Image,
  },
  {
    id: 'camera',
    name: '截屏视觉',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['camera', 'screenshot', 'capture', 'vision', 'ocr', '截屏', '截图', '视觉'],
    phosphor: Camera,
  },
  {
    id: 'video',
    name: '视频创作',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['video', 'movie', 'media', 'stream', 'clip', '视频', '影视', '创作'],
    phosphor: VideoCamera,
  },
  {
    id: 'mic',
    name: '语音听记',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['mic', 'audio', 'voice', 'speech', 'minutes', '语音', '听记', '音频'],
    phosphor: Microphone,
  },
  {
    id: 'design',
    name: '设计画板',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['design', 'figma', 'canva', 'ui', 'canvas', 'whiteboard', '设计', '画板', '原型'],
    phosphor: Shapes,
  },
  {
    id: 'doc',
    name: '文档编辑',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['doc', 'document', 'markdown', 'pdf', 'wiki', '文档', '编辑', '笔记'],
    phosphor: FileText,
  },
  {
    id: 'book',
    name: '技术手册',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['book', 'docs', 'manual', 'reference', 'context7', '手册', '参考', '教程'],
    phosphor: BookOpen,
  },
  {
    id: 'browser',
    name: '浏览器',
    category: 'media',
    categoryLabel: '内容媒体',
    keywords: ['browser', 'playwright', 'puppeteer', 'chrome', 'dom', '浏览器', '页面'],
    phosphor: Browser,
  },
  // 办公协作
  {
    id: 'calendar',
    name: '日程日历',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['calendar', 'schedule', 'meeting', 'event', '日程', '日历', '会议'],
    phosphor: CalendarBlank,
  },
  {
    id: 'chat',
    name: '群聊消息',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['chat', 'message', 'im', 'slack', 'lark', 'dingtalk', '群聊', '消息', '聊天'],
    phosphor: ChatText,
  },
  {
    id: 'mail',
    name: '邮箱收发',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['mail', 'email', 'inbox', 'smtp', '邮箱', '邮件', '收发'],
    phosphor: EnvelopeSimple,
  },
  {
    id: 'todo',
    name: '待办任务',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['todo', 'task', 'linear', 'jira', 'issue', '待办', '任务', '工单'],
    phosphor: CheckSquare,
  },
  {
    id: 'table',
    name: '多维表格',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['table', 'sheet', 'base', 'bitable', 'csv', 'excel', '多维表', '表格'],
    phosphor: Table,
  },
  {
    id: 'folder',
    name: '云盘目录',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['folder', 'drive', 'fs', 'filesystem', 'storage', '云盘', '目录', '文件夹'],
    phosphor: FolderSimple,
  },
  {
    id: 'users',
    name: '通讯录',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['users', 'team', 'contact', 'org', 'member', '通讯录', '成员', '团队'],
    phosphor: Users,
  },
  {
    id: 'chart',
    name: '统计看板',
    category: 'work',
    categoryLabel: '办公协作',
    keywords: ['chart', 'analytics', 'metrics', 'dashboard', 'stats', '统计', '看板', '图表'],
    phosphor: ChartBar,
  },
] as const;

const ICON_BY_ID = new Map<string, UpstreamIconMeta>(
  UPSTREAM_ICON_CATALOG.map((item) => [item.id, item]),
);

const CONTAINER_SIZES: Record<UpstreamIconSize, string> = {
  xs: 'size-[26px] rounded-[7px]',
  sm: 'size-8 rounded-[8px]',
  md: 'size-9 rounded-[9px]',
  lg: 'size-[38px] rounded-[9px]',
};

const GLYPH_SIZES: Record<UpstreamIconSize, string> = {
  xs: 'size-[14px]',
  sm: 'size-4',
  md: 'size-[18px]',
  lg: 'size-[19px]',
};

const STYLE_A_SURFACE =
  'border border-border-strong bg-[#f3f4f6] text-ink-2 dark:bg-[#20232b] dark:text-foreground/90';

/** 解析服务图标元数据，未知或空值回退协议桥接 */
export function resolveUpstreamIconMeta(icon?: string | null): UpstreamIconMeta {
  const normalized = normalizeUpstreamIconValue(icon);
  if (!normalized) {
    return UPSTREAM_ICON_CATALOG[0];
  }
  return ICON_BY_ID.get(normalized) ?? UPSTREAM_ICON_CATALOG[0];
}

/** 按分类与中英文关键词筛选语义图标清单 */
export function filterUpstreamIconCatalog(
  category: UpstreamIconCategory | 'all',
  query: string,
): UpstreamIconMeta[] {
  const q = query.trim().toLowerCase();
  return UPSTREAM_ICON_CATALOG.filter((item) => {
    if (category !== 'all' && item.category !== category) {
      return false;
    }
    if (!q) {
      return true;
    }
    if (
      item.id.includes(q) ||
      item.name.toLowerCase().includes(q) ||
      item.categoryLabel.toLowerCase().includes(q)
    ) {
      return true;
    }
    return item.keywords.some((kw) => kw.toLowerCase().includes(q));
  });
}

/** 渲染单色语义矢量图形 */
export function UpstreamIconGlyph({
  icon,
  className,
}: {
  icon?: string | null;
  className?: string;
}) {
  const meta = resolveUpstreamIconMeta(icon);
  const Comp = meta.phosphor;
  if (!Comp) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn('size-4 shrink-0 select-none', className)}
      >
        <path d="M14.75 11.9V12.25A2.5 2.5 0 0 1 12.25 14.75H5.25A2.5 2.5 0 0 1 2.75 12.25V5.25A2.5 2.5 0 0 1 5.25 2.75H12.25A2.5 2.5 0 0 1 14.75 5.25V6.5" />
        <path d="M9.25 12.1V11.75A2.5 2.5 0 0 1 11.75 9.25H18.75A2.5 2.5 0 0 1 21.25 11.75V18.75A2.5 2.5 0 0 1 18.75 21.25H11.75A2.5 2.5 0 0 1 9.25 18.75V17.5" />
      </svg>
    );
  }
  return (
    <Comp
      weight="regular"
      aria-hidden="true"
      className={cn('size-4 shrink-0 select-none', className)}
    />
  );
}

export interface UpstreamIconProps {
  // 自定义图标标识
  icon?: string | null;
  // 容器尺寸档位
  size?: UpstreamIconSize;
  // 附加类名
  className?: string;
}

/** 渲染风格 A 单色服务图标容器 */
export function UpstreamIcon({ icon, size = 'sm', className }: UpstreamIconProps) {
  const meta = resolveUpstreamIconMeta(icon);
  return (
    <span
      aria-hidden="true"
      data-upstream-icon={meta.id}
      className={cn(
        'grid shrink-0 place-items-center select-none',
        STYLE_A_SURFACE,
        CONTAINER_SIZES[size],
        className,
      )}
    >
      <UpstreamIconGlyph icon={meta.id} className={GLYPH_SIZES[size]} />
    </span>
  );
}

export interface UpstreamIconButtonProps {
  // 当前图标标识
  icon?: string | null;
  // 按钮尺寸档位
  size?: UpstreamIconSize;
  // 未选图标时展示虚线加号占位槽
  placeholderWhenEmpty?: boolean;
  // 禁用交互标记
  disabled?: boolean;
  // 隐藏悬停提示标记
  tooltipDisabled?: boolean;
  // 悬停提示方向
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
  // 浮层展开激活态标记
  active?: boolean;
  // 无障碍展开状态
  ariaExpanded?: boolean;
  // 无障碍浮层类型
  ariaHaspopup?: 'dialog' | 'listbox' | 'menu' | 'true' | boolean;
  // 无障碍标签
  ariaLabel?: string;
  // 点击换标回调
  onClick: () => void;
  // 附加类名
  className?: string;
}

export interface UpstreamIconButtonState {
  // 按钮展示形态
  mode: 'placeholder' | 'selected';
  // 悬停提示文案
  tooltip: string;
  // 默认无障碍标签
  ariaLabel: string;
  // 已解析图标标识
  resolvedIconId?: string;
}

/** 解析图标选择按钮的占位引导态或已选实线态 */
export function resolveUpstreamIconButtonState(
  icon: string | null | undefined,
  placeholderWhenEmpty = false,
): UpstreamIconButtonState {
  const hasSelection = Boolean(icon?.trim());
  if (placeholderWhenEmpty && !hasSelection) {
    return {
      mode: 'placeholder',
      tooltip: '选择图标（未选将使用默认图标）',
      ariaLabel: '选择服务图标',
    };
  }
  const meta = resolveUpstreamIconMeta(icon);
  return {
    mode: 'selected',
    tooltip: '更换图标',
    ariaLabel: '更换服务图标',
    resolvedIconId: meta.id,
  };
}

/** 渲染可换标服务图标按钮或未选态虚线加号引导槽 */
export const UpstreamIconButton = forwardRef<HTMLButtonElement, UpstreamIconButtonProps>(
  function UpstreamIconButton(
    {
      icon,
      size = 'lg',
      placeholderWhenEmpty = false,
      disabled = false,
      tooltipDisabled = false,
      tooltipSide,
      active = false,
      ariaExpanded,
      ariaHaspopup,
      ariaLabel,
      onClick,
      className,
    },
    ref,
  ) {
    const state = resolveUpstreamIconButtonState(icon, placeholderWhenEmpty);
    const isPlaceholder = state.mode === 'placeholder';
    const effectiveSide = tooltipSide ?? (placeholderWhenEmpty ? 'bottom' : 'top');

    return (
      <Tooltip
        content={state.tooltip}
        side={effectiveSide}
        sideOffset={6}
        disabled={disabled || tooltipDisabled}
      >
        <button
          ref={ref}
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? state.ariaLabel}
          aria-expanded={ariaExpanded}
          aria-haspopup={ariaHaspopup}
          data-upstream-icon={isPlaceholder ? undefined : state.resolvedIconId}
          data-upstream-icon-empty={isPlaceholder ? 'true' : undefined}
          onClick={onClick}
          className={cn(
            'group/uico relative inline-flex shrink-0 items-center justify-center p-0 outline-none select-none cursor-pointer',
            'transition-[border-color,transform,background-color,color] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)]',
            'active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring/35',
            'disabled:pointer-events-none disabled:opacity-50',
            isPlaceholder
              ? cn(
                  'border-[1.5px] border-dashed border-slate-300/95 bg-[#fafafa] text-ink-3 hover:border-foreground hover:bg-surface-hover hover:text-foreground dark:border-white/25 dark:bg-white/[0.03] dark:text-ink-3 dark:hover:border-foreground dark:hover:bg-surface-hover dark:hover:text-foreground',
                  active &&
                    'border-foreground bg-surface-hover text-foreground ring-2 ring-ring/20',
                )
              : cn(
                  'border border-border-strong bg-[#f3f4f6] text-foreground hover:border-foreground dark:bg-[#20232b]',
                  active && 'border-foreground ring-2 ring-ring/20',
                ),
            CONTAINER_SIZES[size],
            className,
          )}
        >
          {isPlaceholder ? (
            <Plus weight="regular" aria-hidden="true" className="size-4" />
          ) : (
            <>
              <span className="inline-flex transition-[opacity,transform] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] group-hover/uico:scale-[0.84] group-hover/uico:opacity-[0.14]">
                <UpstreamIconGlyph icon={state.resolvedIconId} className={GLYPH_SIZES[size]} />
              </span>
              <span className="pointer-events-none absolute inset-0 inline-flex scale-[0.76] items-center justify-center opacity-0 blur-[2px] transition-[opacity,transform,filter] duration-[160ms] ease-[cubic-bezier(0.2,0,0,1)] group-hover/uico:scale-100 group-hover/uico:opacity-100 group-hover/uico:blur-none">
                <PencilSimple weight="regular" className="size-4" />
              </span>
            </>
          )}
        </button>
      </Tooltip>
    );
  },
);

export interface UpstreamIconPickerPanelProps {
  // 当前选中图标标识，空值表示未选择
  selectedId?: string | null;
  // 选中图标回调
  onSelect: (id: string) => void;
  // 当前激活分类
  category: UpstreamIconCategory | 'all';
  // 分类切换回调
  onCategoryChange: (next: UpstreamIconCategory | 'all') => void;
  // 搜索关键词
  search: string;
  // 搜索变更回调
  onSearchChange: (next: string) => void;
  // 搜索输入框引用
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

/** 渲染 32 枚 4 分类单色语义图标选择面板内核 */
export function UpstreamIconPickerPanel({
  selectedId,
  onSelect,
  category,
  onCategoryChange,
  search,
  onSearchChange,
  searchInputRef,
}: UpstreamIconPickerPanelProps) {
  const activeId = useMemo(
    () => (selectedId?.trim() ? resolveUpstreamIconMeta(selectedId).id : null),
    [selectedId],
  );
  const filteredList = useMemo(
    () => filterUpstreamIconCatalog(category, search),
    [category, search],
  );

  return (
    <div className="flex flex-col gap-2.5">
      {/* 搜索框与四分类分段筛选 */}
      <div className="flex flex-col gap-2">
        <div className="relative">
          <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-2 size-4 text-ink-3" />
          <Input
            ref={searchInputRef}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="搜索图标名称，如 数据库、终端、桥接…"
            aria-label="搜索服务图标"
            className={cn('bg-card pl-8', search && 'pr-7')}
          />
          {search && (
            <button
              type="button"
              aria-label="清空图标搜索"
              onClick={() => onSearchChange('')}
              className="absolute right-1.5 top-1.5 inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>

        <div
          role="tablist"
          aria-label="图标分类"
          className="flex flex-wrap gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={category === 'all'}
            onClick={() => onCategoryChange('all')}
            className={cn(
              'rounded-[6px] px-2.5 py-1 text-[0.71875rem] transition-colors cursor-pointer select-none',
              category === 'all'
                ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                : 'font-medium text-ink-2 hover:text-foreground',
            )}
          >
            全部 ({UPSTREAM_ICON_CATALOG.length})
          </button>
          {UPSTREAM_ICON_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={category === cat.id}
              onClick={() => onCategoryChange(cat.id)}
              className={cn(
                'rounded-[6px] px-2.5 py-1 text-[0.71875rem] transition-colors cursor-pointer select-none',
                category === cat.id
                  ? 'bg-card font-semibold text-foreground shadow-[var(--nav-shadow)]'
                  : 'font-medium text-ink-2 hover:text-foreground',
              )}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* 32 枚图标 8 列网格 */}
      <div className="grid max-h-[min(56vh,360px)] grid-cols-4 gap-1.5 overflow-y-auto p-0.5 sm:max-h-none sm:grid-cols-8 sm:overflow-visible">
        {filteredList.length === 0 ? (
          <div className="col-span-full py-8 text-center text-[0.75rem] text-ink-3">
            未找到匹配图标
          </div>
        ) : (
          filteredList.map((item) => {
            const picked = activeId !== null && activeId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.name}
                aria-pressed={picked}
                onClick={() => onSelect(item.id)}
                className={cn(
                  'flex h-[54px] flex-col items-center justify-center gap-1 rounded-[8px] border px-0.5 py-1.5 transition-colors cursor-pointer select-none',
                  picked
                    ? 'border-primary bg-card text-foreground shadow-[inset_0_0_0_1px_var(--primary)]'
                    : 'border-border bg-card-subtle text-ink-2 hover:border-border-strong hover:bg-surface-hover hover:text-foreground',
                )}
              >
                <UpstreamIconGlyph icon={item.id} className="size-[18px]" />
                <span className="max-w-full truncate text-[0.625rem] leading-tight">
                  {item.name}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface IconPickerPopoverProps {
  // 浮层开启状态
  open: boolean;
  // 状态变更回调
  onOpenChange: (open: boolean) => void;
  // 锚点元素引用
  anchorRef: RefObject<HTMLElement | null>;
  // 当前已选图标标识
  value?: string | null;
  // 允许未选态与清空回未选态
  allowEmpty?: boolean;
  // 选定图标回调
  onSelect: (nextIcon: string | undefined) => void;
}

/** 渲染锚定于触发按钮的轻量图标选择浮层 */
export function IconPickerPopover({
  open,
  onOpenChange,
  anchorRef,
  value,
  allowEmpty = false,
  onSelect,
}: IconPickerPopoverProps) {
  const [category, setCategory] = useState<UpstreamIconCategory | 'all'>('all');
  const [search, setSearch] = useState('');
  const [coords, setCoords] = useState<{ x: number; y: number } | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const focusedOnOpenRef = useRef(false);

  const hasExplicitSelection = Boolean(value?.trim());
  const isEmptyState = allowEmpty && !hasExplicitSelection;
  const currentMeta = useMemo(() => resolveUpstreamIconMeta(value), [value]);

  useEffect(() => {
    if (!open) {
      focusedOnOpenRef.current = false;
      return;
    }
    setCategory('all');
    setSearch('');
  }, [open]);

  // 追踪锚点位置并防裁切溢出视口
  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    const referenceEl = anchorRef.current;
    const floatingEl = panelRef.current;
    if (!referenceEl || !floatingEl) return;

    let disposed = false;
    const update = () => {
      void computePosition(referenceEl, floatingEl, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 })],
      }).then(({ x, y }) => {
        if (disposed) return;
        setCoords({ x, y });
      });
    };

    update();
    const cleanup = autoUpdate(referenceEl, floatingEl, update);
    return () => {
      disposed = true;
      cleanup();
    };
  }, [open, anchorRef]);

  const handleDismiss = useCallback(
    (reason: DismissReason) => {
      if (reason === 'escape' && panelRef.current?.contains(document.activeElement)) {
        anchorRef.current?.focus({ preventScroll: true });
      }
      onOpenChange(false);
    },
    [anchorRef, onOpenChange],
  );

  // 接入全局层栈以协同 Drawer 焦点陷阱与 Escape 键
  useDismiss(open, handleDismiss, panelRef, {
    behavior: 'consume',
    ignore: (target) => Boolean(anchorRef.current?.contains(target)),
  });

  // 定位完成后自动聚焦搜索框
  useEffect(() => {
    if (!open || !coords || focusedOnOpenRef.current) return;
    focusedOnOpenRef.current = true;
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open, coords]);

  const handlePickIcon = (id: string) => {
    onSelect(allowEmpty ? id : normalizeUpstreamIconValue(id));
    onOpenChange(false);
  };

  const handleClearIcon = () => {
    onSelect(undefined);
    onOpenChange(false);
  };

  const canClear = allowEmpty ? hasExplicitSelection : Boolean(normalizeUpstreamIconValue(value));

  if (!open || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="选择服务图标"
      style={{
        position: 'fixed',
        left: coords ? `${coords.x}px` : 0,
        top: coords ? `${coords.y}px` : 0,
        opacity: coords ? 1 : 0,
        pointerEvents: coords ? 'auto' : 'none',
      }}
      className="z-[55] w-[min(34rem,calc(100vw-24px))] space-y-2.5 rounded-[12px] border border-border-strong bg-popover p-3.5 text-popover-foreground shadow-[0_16px_40px_-10px_rgba(15,23,42,0.22),0_0_0_1px_rgba(15,23,42,0.04)] dark:shadow-[0_20px_48px_-10px_rgba(0,0,0,0.68),0_0_0_1px_rgba(255,255,255,0.06)]"
    >
      {/* 浮层顶栏当前图标预览与快捷重置 */}
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {isEmptyState ? (
            <span
              aria-hidden="true"
              className="grid size-[26px] shrink-0 place-items-center rounded-[7px] border-[1.5px] border-dashed border-slate-300/95 bg-[#fafafa] text-ink-3 dark:border-white/25 dark:bg-white/[0.03]"
            >
              <Plus weight="regular" className="size-3.5" />
            </span>
          ) : (
            <UpstreamIcon icon={currentMeta.id} size="xs" className="text-foreground" />
          )}
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-[0.78125rem] font-semibold text-foreground">
              {isEmptyState ? '未选择图标' : currentMeta.name}
            </span>
            <span className="shrink-0 text-[0.6875rem] text-ink-3">
              {isEmptyState ? '保存时使用默认图标' : currentMeta.categoryLabel}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={!canClear}
            onClick={handleClearIcon}
            className="h-6 rounded-[6px] px-2 text-[0.6875rem] text-ink-2 hover:text-foreground"
          >
            {allowEmpty ? '清空图标' : '恢复默认'}
          </Button>
          <button
            type="button"
            aria-label="关闭图标选择器"
            onClick={() => {
              anchorRef.current?.focus({ preventScroll: true });
              onOpenChange(false);
            }}
            className="inline-flex size-6 items-center justify-center rounded-[6px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      <UpstreamIconPickerPanel
        selectedId={isEmptyState ? undefined : currentMeta.id}
        onSelect={handlePickIcon}
        category={category}
        onCategoryChange={setCategory}
        search={search}
        onSearchChange={setSearch}
        searchInputRef={searchInputRef}
      />
    </div>,
    document.body,
  );
}

export interface IconPickerDialogProps {
  // 弹窗开启状态
  open: boolean;
  // 状态变更回调
  onOpenChange: (open: boolean) => void;
  // 当前目标服务名
  serviceName?: string;
  // 当前已选图标标识
  value?: string | null;
  // 保存提交中状态
  saving?: boolean;
  // 确认保存回调
  onSave: (nextIcon: string | undefined) => void | Promise<void>;
}

/** 渲染 32 枚 4 分类单色语义图标选择弹窗 */
export function IconPickerDialog({
  open,
  onOpenChange,
  serviceName,
  value,
  saving = false,
  onSave,
}: IconPickerDialogProps) {
  const [draftId, setDraftId] = useState<string>(DEFAULT_UPSTREAM_ICON_ID);
  const [category, setCategory] = useState<UpstreamIconCategory | 'all'>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!open) return;
    setDraftId(normalizeUpstreamIconValue(value) ?? DEFAULT_UPSTREAM_ICON_ID);
    setCategory('all');
    setSearch('');
  }, [open, value]);

  const currentMeta = useMemo(() => resolveUpstreamIconMeta(draftId), [draftId]);

  const handleConfirmSave = async () => {
    if (saving) return;
    const normalized = normalizeUpstreamIconValue(draftId);
    await onSave(normalized);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="w-[min(94vw,36.5rem)] max-w-[36.5rem] gap-3 rounded-[12px] p-5">
        <div className="flex items-center justify-between gap-3 border-b border-border pb-3 pr-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <UpstreamIcon icon={currentMeta.id} size="md" className="text-foreground" />
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-1.5 truncate text-[0.875rem] font-semibold text-foreground">
                <span>选择服务图标</span>
                {serviceName?.trim() && (
                  <>
                    <span className="text-ink-3">·</span>
                    <span className="truncate font-mono text-[0.8125rem] font-medium">
                      {serviceName.trim()}
                    </span>
                  </>
                )}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-[0.71875rem] text-ink-3">
                当前选中：{currentMeta.name}（{currentMeta.categoryLabel}）
              </DialogDescription>
            </div>
          </div>
        </div>

        <UpstreamIconPickerPanel
          selectedId={draftId}
          onSelect={setDraftId}
          category={category}
          onCategoryChange={setCategory}
          search={search}
          onSearchChange={setSearch}
        />

        {/* 底栏恢复默认与确认 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving || !normalizeUpstreamIconValue(draftId)}
            onClick={() => setDraftId(DEFAULT_UPSTREAM_ICON_ID)}
            className="h-7 rounded-[7px] px-2.5 text-[0.75rem] text-ink-2 hover:text-foreground"
          >
            恢复默认（协议桥接）
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
              className="h-7 rounded-[7px] px-3 text-[0.75rem]"
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void handleConfirmSave()}
              className="h-7 rounded-[7px] px-3.5 text-[0.75rem]"
            >
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

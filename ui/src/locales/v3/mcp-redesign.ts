import type { ResolvedLanguage } from '@/lib/api';
import { normalizeLocale } from '@/lib/locale-core';
import { enMcpV3 } from '@/locales/en/mcp-v3';
import { getCachedLocaleBundle } from '@/locales/loader';

export interface McpV3Messages {
  tabs: {
    myServices: string;
    localDiscovery: string;
  };
  actions: {
    addMcp: string;
    refresh: string;
    back: string;
    bulkManage: string;
    bulkDone: string;
    groupByScope: string;
    groupByScopeOnTip: string;
    groupByScopeOffTip: string;
    viewCard: string;
    viewList: string;
    reconnect: string;
    reconnectNow: string;
    viewError: string;
    sleep: string;
    wake: string;
    sleepGroup: string;
    switchScope: string;
    limitClients: string;
    editClients: string;
    enable: string;
    disable: string;
    deleteService: string;
    quickActions: string;
    moreActions: string;
    copyStandardJson: string;
    showSecrets: string;
    hideSecrets: string;
    editConfig: string;
    saving: string;
    testConnection: string;
    testing: string;
    saveAndEnable: string;
    cancel: string;
    apply: string;
    clear: string;
    copy: string;
    retry: string;
  };
  toolbar: {
    searchPlaceholder: string;
    filterActive: string;
    filterOffline: string;
    selectedCount: string;
    selectAll: string;
    clearSelection: string;
    setGlobal: string;
    bindProjects: string;
    applyProjects: string;
    bulkSleep: string;
    bulkDisable: string;
  };
  groups: {
    global: string;
    unassigned: string;
    runningReadyStat: string;
    sleepingStat: string;
    offlineStat: string;
    selectGroupAria: string;
  };
  transport: {
    stdioManaged: string;
    dockerManaged: string;
    httpManaged: string;
    sseManaged: string;
    httpExternal: string;
    sseExternal: string;
  };
  card: {
    toolsCount: string;
    restrictedClientsTip: string;
    offlineFallbackError: string;
    noServicesTitle: string;
    noServicesDesc: string;
    noMatchTitle: string;
    resetFilters: string;
    goLocalDiscovery: string;
  };
  discovery: {
    description: string;
    adoptAll: string;
    adoptOne: string;
    adoptedBadge: string;
    adopting: string;
    rescan: string;
    emptyTitle: string;
    emptyDesc: string;
    adoptedToast: string;
    adoptedAllToast: string;
    adoptFailed: string;
    scanFailed: string;
  };
  detail: {
    scopeLabel: string;
    clientVisibilityLabel: string;
    tabTools: string;
    tabRuntime: string;
    tabConfig: string;
    runtimeStatusLabel: string;
    runtimeMemoryLabel: string;
    runtimeTransportLabel: string;
    stderrHeading: string;
    stderrEmpty: string;
    stderrClearedToast: string;
    stderrClearFailed: string;
    stopInstanceFailed: string;
    stderrClearConfirmTitle: string;
    stderrClearConfirmDesc: string;
    stderrClearConfirmBtn: string;
    stderrCopiedToast: string;
    recentCallsHeading: string;
    recentCallsLoading: string;
    recentCallsEmpty: string;
    configHeading: string;
    configTransportLabel: string;
    configEndpointLabel: string;
    configEnvLabel: string;
    configHeadersLabel: string;
    configSleepLabel: string;
    configSleepOnDemand: string;
    configSleepAlwaysOn: string;
    configSleepManual: string;
    configSleepExternal: string;
    configNone: string;
    copiedJsonToast: string;
    copiedRedactedJsonToast: string;
    deleteConfirmTitle: string;
    deleteConfirmDesc: string;
    deleteConfirmBtn: string;
    deletedToast: string;
    deleteFailed: string;
  };
  addModal: {
    title: string;
    smartPasteLabel: string;
    smartPasteTip: string;
    smartPastePlaceholder: string;
    sampleJson: string;
    sampleNpx: string;
    parsedHeading: string;
    advancedOptionsToggle: string;
    serviceNameLabel: string;
    serviceNamePlaceholder: string;
    commandLabel: string;
    commandPlaceholder: string;
    argsLabel: string;
    argsPlaceholder: string;
    urlLabel: string;
    urlPlaceholder: string;
    scopeLabel: string;
    testSuccess: string;
    testFailed: string;
    createSuccess: string;
    createFailed: string;
    parseUnrecognized: string;
    nameRequired: string;
    endpointRequired: string;
    useDockerManaged: string;
  };
  toasts: {
    batchGlobalDone: string;
    batchScopeDone: string;
    batchSleepDone: string;
    batchDisableDone: string;
    batchFailed: string;
    sleepGroupDone: string;
    reconnectOk: string;
    reconnectFailed: string;
  };
  projectMcp: {
    searchPlaceholder: string;
    bulkRemove: string;
    confirmBulkRemoveTitle: string;
    confirmBulkRemoveDesc: string;
    confirmBulkRemoveBtn: string;
    bulkRemovedToast: string;
    noMatch: string;
  };
  popover: {
    globalScope: string;
    unassignedScope: string;
    selectedProjects: string;
  };
}

/** Resolve localized MCP redesign copy across all 8 locales with English fallback */
export function getMcpV3Text(locale: ResolvedLanguage | string): McpV3Messages {
  const resolved = normalizeLocale(locale);
  return getCachedLocaleBundle(resolved)?.mcpV3 ?? enMcpV3;
}

/** Hook returning localized MCP redesign copy for the active locale */
export function useMcpV3Text(locale: ResolvedLanguage | string): McpV3Messages {
  return getMcpV3Text(locale);
}

/** Interpolate `{key}` placeholders in a localized template string */
export function fmtMcpText(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`,
  );
}

import { Copy, Eye, EyeSlash, PencilSimple } from '@phosphor-icons/react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { formatUpstreamEndpoint } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { copyWithToast } from '@/lib/toast';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { UpstreamDetailV3 } from './mcp-v3-api';
import {
  buildStandardMcpJson,
  formatMcpTransportLabel,
  isManagedMcpService,
} from './mcp-v3-helpers';

export interface McpDetailConfigTabProps {
  detail: UpstreamDetailV3;
  onOpenFullEditor: () => void;
}

/** Detail Tab 3: connection & env summary with masked secrets toggle, standard JSON copy, and full editor trigger */
export function McpDetailConfigTab({ detail, onOpenFullEditor }: McpDetailConfigTabProps) {
  const { locale } = useI18n();
  const text = useMcpV3Text(locale);
  const [showSecrets, setShowSecrets] = useState(false);

  const activeDef = showSecrets ? detail.definition : detail.redactedDefinition;
  const endpoint = formatUpstreamEndpoint(activeDef);
  const isManaged = isManagedMcpService({
    transport: detail.definition.transport,
    managed: detail.lifecycle.managed,
    definition: detail.definition,
  });
  const transportLabel = formatMcpTransportLabel(
    {
      transport: detail.definition.transport,
      managed: detail.lifecycle.managed,
      definition: detail.definition,
    },
    text,
  );

  const envEntries = Object.entries(activeDef.env ?? {});
  const headerEntries = Object.entries(activeDef.headers ?? {});

  const sleepPolicyText = (() => {
    if (!isManaged) return text.detail.configSleepExternal;
    const policy = detail.definition.sleepPolicy ?? 'on_demand';
    if (policy === 'always_on') return text.detail.configSleepAlwaysOn;
    if (policy === 'manual') return text.detail.configSleepManual;
    const minutes = Math.max(1, Math.round((detail.definition.idleSleepSec ?? 600) / 60));
    return fmtMcpText(text.detail.configSleepOnDemand, { minutes });
  })();

  const handleCopyJson = () => {
    const json = buildStandardMcpJson(detail.name, activeDef);
    void copyWithToast(
      json,
      showSecrets ? text.detail.copiedJsonToast : text.detail.copiedRedactedJsonToast,
    );
  };

  return (
    <div
      data-mcp-detail-config="true"
      className="rounded-[9px] border border-border bg-card p-4 shadow-none"
    >
      <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-3">
        <h4 className="text-[0.8125rem] font-semibold text-foreground">
          {text.detail.configHeading}
        </h4>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-mcp-config-toggle-secrets="true"
            onClick={() => setShowSecrets((prev) => !prev)}
            className="h-7 rounded-[6px] px-2.5 text-[11.5px]"
          >
            {showSecrets ? <EyeSlash className="size-3.5" /> : <Eye className="size-3.5" />}
            <span>{showSecrets ? text.actions.hideSecrets : text.actions.showSecrets}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-mcp-config-copy-json="true"
            onClick={handleCopyJson}
            className="h-7 rounded-[6px] px-2.5 text-[11.5px]"
          >
            <Copy className="size-3.5" />
            <span>{text.actions.copyStandardJson}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            data-mcp-config-edit="true"
            onClick={onOpenFullEditor}
            className="h-7 rounded-[6px] px-2.5 text-[11.5px]"
          >
            <PencilSimple className="size-3.5" />
            <span>{text.actions.editConfig}</span>
          </Button>
        </div>
      </div>

      <dl className="space-y-3 text-[12px]">
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_1fr] sm:items-baseline">
          <dt className="text-ink-3">{text.detail.configTransportLabel}</dt>
          <dd className="font-medium text-foreground">{transportLabel}</dd>
        </div>

        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_1fr] sm:items-baseline">
          <dt className="text-ink-3">{text.detail.configEndpointLabel}</dt>
          <dd className="break-all font-mono text-[11.5px] text-foreground">
            {endpoint || text.detail.configNone}
          </dd>
        </div>

        {detail.definition.transport === 'stdio' ? (
          <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_1fr] sm:items-start">
            <dt className="text-ink-3">{text.detail.configEnvLabel}</dt>
            <dd>
              {envEntries.length === 0 ? (
                <span className="text-ink-3">{text.detail.configNone}</span>
              ) : (
                <div className="space-y-1">
                  {envEntries.map(([k, v]) => (
                    <div
                      key={k}
                      className="break-all rounded-[6px] bg-card-subtle px-2 py-1 font-mono text-[11.5px] text-foreground"
                    >
                      {k}={v}
                    </div>
                  ))}
                </div>
              )}
            </dd>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_1fr] sm:items-start">
            <dt className="text-ink-3">{text.detail.configHeadersLabel}</dt>
            <dd>
              {headerEntries.length === 0 ? (
                <span className="text-ink-3">{text.detail.configNone}</span>
              ) : (
                <div className="space-y-1">
                  {headerEntries.map(([k, v]) => (
                    <div
                      key={k}
                      className="break-all rounded-[6px] bg-card-subtle px-2 py-1 font-mono text-[11.5px] text-foreground"
                    >
                      {k}: {v}
                    </div>
                  ))}
                </div>
              )}
            </dd>
          </div>
        )}

        <div className="grid grid-cols-1 gap-1 sm:grid-cols-[120px_1fr] sm:items-baseline">
          <dt className="text-ink-3">{text.detail.configSleepLabel}</dt>
          <dd className="text-foreground">{sleepPolicyText}</dd>
        </div>
      </dl>
    </div>
  );
}

import { ClientAvatar } from '@/components/client-icon';
import { CodeSnippet } from '@/components/code-snippet';
import { LazyRoutingRuleSection } from '@/components/token-page-sections';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import type { EntryTokenItem } from '@/lib/api';
import { buildClientMcpSnippet } from '@/lib/client-snippets';
import { useI18n } from '@/lib/i18n';
import { resolveTokenColorHex } from '@/lib/palette';

export interface TokenSnippetDialogProps {
  token: EntryTokenItem | null;
  mcpUrl: string;
  isDark: boolean;
  onClose: () => void;
}

/** Modal dialog displaying manual MCP configuration snippet for a client token */
export function TokenSnippetDialog({ token, mcpUrl, isDark, onClose }: TokenSnippetDialogProps) {
  const { t } = useI18n();
  const snippet = token
    ? buildClientMcpSnippet(mcpUrl, token.token, token.clientKind, token.name)
    : null;

  return (
    <Dialog
      open={Boolean(token)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[88dvh] w-[min(92vw,38rem)] max-w-[38rem] overflow-y-auto px-6 py-5 md:w-[min(calc(100vw-var(--zv-sidebar-width)-2rem),38rem)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {token && (
              <ClientAvatar
                name={token.name}
                clientKind={token.clientKind}
                colorHex={resolveTokenColorHex(token.color, token.name)}
                isDark={isDark}
                size="xs"
              />
            )}
            <span>{t('tokens.page.snippetDialogTitle', { name: token?.name ?? '' })}</span>
          </DialogTitle>
          <DialogDescription>
            {t('tokens.page.snippetDescBefore')}
            <code className="rounded-[5px] bg-secondary px-1 py-0.5 font-mono text-[0.6875rem] text-foreground">
              /gateway
            </code>
            {t('tokens.page.snippetDescAfter')}
          </DialogDescription>
        </DialogHeader>

        {snippet && (
          <div className="min-w-0 max-w-full space-y-3 pb-1">
            <div className="space-y-1.5">
              <CodeSnippet
                title={snippet.title}
                language={snippet.language}
                code={snippet.code}
                copyNotice={t('tokens.apply.copiedSnippet', { title: snippet.title })}
              />
              {snippet.configPathHint && (
                <p className="text-[0.6875rem] text-ink-3">
                  {t('tokens.page.configPathLabel')}
                  <code className="font-mono text-ink-2">{snippet.configPathHint}</code>
                </p>
              )}
            </div>
            <LazyRoutingRuleSection />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

import { ArrowSquareOut } from '@phosphor-icons/react';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { MarketSourceIcon } from '@/components/market/MarketSourceIcon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { openWebUrl } from '@/lib/git-url';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { defaults, type Kind, type Source, validDirectory } from './catalog';

type Stored = { custom: Source[]; selected: string };
function read(key: string): Stored {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(parsed?.custom))
      return {
        custom: parsed.custom.filter(
          (x: Source) =>
            typeof x?.name === 'string' &&
            typeof x?.id === 'string' &&
            x.id.startsWith('custom-') &&
            validDirectory(x.url),
        ),
        selected: parsed.selected,
      };
  } catch {}
  return { custom: [], selected: '' };
}

/** Manage built-in and custom market sources persisted per kind */
export function useSources(kind: Kind) {
  const { t } = useI18n();
  const key = `zevan.market.v1.${kind}`;
  const [stored, setStored] = useState(() => read(key));
  const [error, setError] = useState(false);
  const all = [...defaults[kind], ...stored.custom];
  const current = all.find((x) => x.id === stored.selected) ?? all[0];
  function update(custom: Source[], selected: string) {
    const next = { custom, selected };
    setStored(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setError(false);
    } catch {
      setError(true);
    }
  }
  return {
    all,
    current,
    error: error ? t('market.storage') : null,
    choose: (id: string) => update(stored.custom, id),
    save: (x: Source) => {
      if (!x.id.startsWith('custom-')) return;
      const others = stored.custom.filter((o) => o.id !== x.id);
      update([...others, x], current.id);
    },
    remove: (id: string) => {
      if (!stored.custom.some((x) => x.id === id)) return;
      update(
        stored.custom.filter((x) => x.id !== id),
        current.id === id ? defaults[kind][0].id : current.id,
      );
    },
  };
}

/** Modal dialog for viewing built-in source homepages and managing custom sources */
export function SourceManager({
  sources,
  onClose,
}: {
  sources: ReturnType<typeof useSources>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Source | null>(null);
  const [deleting, setDeleting] = useState<Source | null>(null);
  const [error, setError] = useState('');
  const back = () => {
    setDraft(null);
    setError('');
  };
  function submit() {
    if (!draft) return;
    const url = validDirectory(draft.url.trim());
    if (!url) {
      setError(t('market.invalid'));
      return;
    }
    const name = draft.name.trim();
    if (!name) return;
    if (
      sources.all.some(
        (x) => x.id !== draft.id && (x.url === url || x.name.toLowerCase() === name.toLowerCase()),
      )
    ) {
      setError(t('market.duplicate'));
      return;
    }
    sources.save({ name, url, id: draft.id || `custom-${crypto.randomUUID()}` });
    back();
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] w-[min(92vw,34rem)] gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b border-border px-5 py-3.5">
          <DialogTitle>
            {draft ? (draft.id ? t('market.edit') : t('market.add')) : t('market.manage')}
          </DialogTitle>
        </DialogHeader>
        {draft ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
            className="space-y-4 p-5"
          >
            <label htmlFor="catalog-name" className="block space-y-1.5">
              <span>{t('market.name')}</span>
              <Input
                id="catalog-name"
                required
                maxLength={72}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label htmlFor="catalog-address" className="block space-y-1.5">
              <span>{t('market.address')}</span>
              <Input
                id="catalog-address"
                required
                maxLength={2048}
                placeholder="https://example.com/index.json"
                value={draft.url}
                onChange={(e) => setDraft({ ...draft, url: e.target.value })}
              />
            </label>
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={back}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={!draft.name.trim() || !draft.url.trim()}>
                {t('common.save')}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <div className="min-h-0 divide-y divide-border overflow-y-auto px-5">
              {sources.all.map((x) => {
                // Show official homepage for built-in markets and entered URL for custom sources
                const displayUrl = x.homepage ?? x.url;
                return (
                  <div key={x.id} className="flex items-center gap-2.5 py-3">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-card-subtle">
                      <MarketSourceIcon
                        sourceId={x.id}
                        url={x.url}
                        homepage={x.homepage}
                        className="size-4"
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[13px] font-[550] tracking-[-0.01em]">{x.name}</p>
                      <a
                        href={displayUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.preventDefault();
                          void openWebUrl(displayUrl).catch(() =>
                            appToast.error(t('common.operationFailed')),
                          );
                        }}
                        className="inline-flex max-w-full items-center gap-1 font-mono text-[12px] text-ink-3 hover:text-foreground hover:underline"
                        title={displayUrl}
                      >
                        <span className="truncate">{displayUrl}</span>
                        <ArrowSquareOut aria-hidden="true" className="size-3 shrink-0" />
                      </a>
                    </div>
                    {x.id.startsWith('custom-') && (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setDraft(x)}
                        >
                          {t('market.edit')}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="text-destructive"
                          onClick={() => setDeleting(x)}
                        >
                          {t('market.delete')}
                        </Button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <DialogFooter className="border-t border-border px-5 py-3">
              <Button
                type="button"
                size="sm"
                onClick={() => setDraft({ id: '', name: '', url: '' })}
              >
                {t('market.add')}
              </Button>
            </DialogFooter>
          </>
        )}
        {deleting && (
          <ConfirmDialog
            open
            title={`${t('market.delete')} · ${deleting.name}`}
            description={t('market.confirm')}
            confirmText={t('market.delete')}
            onOpenChange={(v) => {
              if (!v) setDeleting(null);
            }}
            onConfirm={() => {
              sources.remove(deleting.id);
              setDeleting(null);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

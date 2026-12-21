import { ArrowLeft, DownloadSimple, FolderOpen } from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CatalogLogo } from '@/components/skills/CatalogLogo';
import { SkillFileWorkbench } from '@/components/skills/SkillFileWorkbench';
import { Button } from '@/components/ui/button';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { isEditableTarget, isImeComposingEvent, isModalOrOverlayOpen } from '@/lib/keyboard-guards';
import { hasOpenLayer } from '@/lib/layers';
import type {
  SkillFileContentDto,
  SkillFileNodeDto,
  SkillImportInspectionDto,
} from '@/lib/skills-api';
import { appToast } from '@/lib/toast';
import { formatMarketCategoryLabel } from '@/locales/v3/market-categories';
import { mapFileNodesToEntries } from '@/pages/skills/library/skill-helpers';
import type { Item, Source } from './catalog';
import { MarketOrigin, MarketStatsStrip } from './MarketItems';
import {
  type MarketSkillPreviewMode,
  previewMarketSkill,
  readMarketSkillPreviewFile,
  stageMarketSkillImport,
} from './market-staging-api';

export interface MarketSkillSourceMeta {
  id: string;
  name: string;
  homepage?: string;
}

export interface MarketSkillDetailViewProps {
  item: Item;
  source: Source;
  captureLogoThumbnail: (img?: HTMLImageElement | null) => string | undefined;
  onBack: () => void;
  onInspect?: (data: SkillImportInspectionDto, source?: MarketSkillSourceMeta) => void;
}

type PreviewStatus = 'loading' | 'ready' | 'manual_git_required' | 'fallback';

interface LoadedFileState {
  path: string;
  content: string;
  isBinary: boolean;
  isTooLarge: boolean;
  loadError: string | null;
}

function toLoadedFile(path: string, dto: SkillFileContentDto): LoadedFileState {
  return {
    path,
    content: dto.text ?? '',
    isBinary: dto.isBinary,
    isTooLarge: Boolean(dto.isTooLarge),
    loadError: null,
  };
}

const CARD_ICON_CLS = 'size-3.5';
const TREE_SKELETONS = ['h-3.5 w-20', 'h-6 w-full', 'h-6 w-4/5', 'h-6 w-3/4'] as const;
const BODY_SKELETONS = ['h-5 w-1/3', 'h-3.5 w-5/6', 'h-3.5 w-2/3', 'h-3.5 w-3/4'] as const;

interface PreviewState {
  status: PreviewStatus;
  mode: MarketSkillPreviewMode | null;
  previewId: string | null;
  files: SkillFileNodeDto[];
  totalSizeBytes?: number;
}

const EMPTY_PREVIEW: PreviewState = {
  status: 'fallback',
  mode: null,
  previewId: null,
  files: [],
};

/** Full-width read-only skill market detail view backed by zero-disk preview API */
export function MarketSkillDetailView({
  item,
  source,
  captureLogoThumbnail,
  onBack,
  onInspect,
}: MarketSkillDetailViewProps) {
  const { locale, t } = useI18n();
  const logoRef = useRef<HTMLImageElement>(null);
  const tRef = useRef(t);
  tRef.current = t;

  const previewUrl = item.download || item.source || '';
  const itemSubpath = item.subpath;
  const itemFormat = item.format;

  const [previewReq, setPreviewReq] = useState<{ seq: number; forceGitClone: boolean }>({
    seq: 0,
    forceGitClone: false,
  });
  const [preview, setPreview] = useState<PreviewState>(() => ({
    ...EMPTY_PREVIEW,
    status: previewUrl ? 'loading' : 'fallback',
  }));
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [loadedFile, setLoadedFile] = useState<LoadedFileState | null>(null);
  const [fileReadAttempt, setFileReadAttempt] = useState(0);
  const [stagingImport, setStagingImport] = useState(false);

  const mountedRef = useRef(true);
  const fileCacheRef = useRef<Map<string, SkillFileContentDto>>(new Map());
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const captureLogoRef = useRef(captureLogoThumbnail);
  captureLogoRef.current = captureLogoThumbnail;
  const itemKeyRef = useRef(`${previewUrl}::${itemSubpath ?? ''}`);

  const handleBack = useCallback(() => onBackRef.current(), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Support Escape key return when no modal, popover, or editable control is active
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        isImeComposingEvent(event) ||
        isEditableTarget(event.target) ||
        isEditableTarget(document.activeElement) ||
        hasOpenLayer() ||
        isModalOrOverlayOpen()
      ) {
        return;
      }
      event.preventDefault();
      handleBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleBack]);

  // Reset manual git trigger when switching to a different market item
  useEffect(() => {
    const nextKey = `${previewUrl}::${itemSubpath ?? ''}`;
    if (itemKeyRef.current !== nextKey) {
      itemKeyRef.current = nextKey;
      setPreviewReq({ seq: 0, forceGitClone: false });
    }
  }, [previewUrl, itemSubpath]);

  // Fetch zero-disk preview on entry or on-demand Git preview click
  useEffect(() => {
    fileCacheRef.current.clear();
    setActiveFilePath(null);
    setLoadedFile(null);
    setLoadingFile(false);
    setFileReadAttempt(0);

    if (!previewUrl) {
      setPreview(EMPTY_PREVIEW);
      return;
    }

    const ctrl = new AbortController();
    setPreview({ ...EMPTY_PREVIEW, status: 'loading' });

    void (async () => {
      try {
        const res = await previewMarketSkill(
          {
            url: previewUrl,
            ...(itemSubpath ? { subpath: itemSubpath } : {}),
            force_git_clone: previewReq.forceGitClone,
            ...(itemFormat ? { format: itemFormat } : {}),
          },
          ctrl.signal,
        );
        if (ctrl.signal.aborted || !mountedRef.current) return;

        if (res.mode === 'manual_git_required') {
          setPreview({
            ...EMPTY_PREVIEW,
            status: 'manual_git_required',
            mode: res.mode,
            previewId: res.previewId,
          });
          return;
        }
        if (res.files.length === 0) {
          setPreview({
            ...EMPTY_PREVIEW,
            status: 'fallback',
            mode: res.mode,
            previewId: res.previewId,
          });
          return;
        }

        const initialPath = res.defaultPath;
        if (initialPath && res.defaultContent) {
          fileCacheRef.current.set(`${res.previewId ?? ''}:${initialPath}`, res.defaultContent);
          setLoadedFile(toLoadedFile(initialPath, res.defaultContent));
        }
        setActiveFilePath(initialPath);
        setPreview({
          status: 'ready',
          mode: res.mode,
          previewId: res.previewId,
          files: res.files,
          totalSizeBytes: res.totalSizeBytes,
        });
      } catch {
        if (ctrl.signal.aborted || !mountedRef.current) return;
        setPreview({ ...EMPTY_PREVIEW, status: 'fallback', mode: 'fallback' });
      }
    })();

    return () => ctrl.abort();
  }, [previewUrl, itemSubpath, itemFormat, previewReq]);

  const { status: previewStatus, mode: previewMode, previewId, files, totalSizeBytes } = preview;

  // Load secondary file content on demand via zero-disk preview read API
  useEffect(() => {
    if (previewStatus !== 'ready' || !activeFilePath) return;
    const cacheKey = `${previewId ?? ''}:${activeFilePath}`;
    const cached = fileReadAttempt === 0 ? fileCacheRef.current.get(cacheKey) : undefined;
    if (cached) {
      setLoadedFile(toLoadedFile(activeFilePath, cached));
      setLoadingFile(false);
      return;
    }
    if (!previewId) return;

    const ctrl = new AbortController();
    setLoadingFile(true);
    readMarketSkillPreviewFile(previewId, activeFilePath, ctrl.signal)
      .then((dto) => {
        if (ctrl.signal.aborted || !mountedRef.current) return;
        fileCacheRef.current.set(cacheKey, dto);
        setLoadedFile(toLoadedFile(activeFilePath, dto));
      })
      .catch((err) => {
        if (ctrl.signal.aborted || !mountedRef.current) return;
        setLoadedFile({
          path: activeFilePath,
          content: '',
          isBinary: false,
          isTooLarge: false,
          loadError: getErrorMessage(err),
        });
      })
      .finally(() => {
        if (!ctrl.signal.aborted && mountedRef.current) setLoadingFile(false);
      });

    return () => ctrl.abort();
  }, [previewStatus, previewId, activeFilePath, fileReadAttempt]);

  const fileEntries = useMemo(() => mapFileNodesToEntries(files), [files]);
  const activeLoaded = loadedFile?.path === activeFilePath ? loadedFile : null;
  const categoryLabel = item.category ? formatMarketCategoryLabel(item.category, locale) : '';
  const authorLicense = [item.author, item.license].filter(Boolean).join(' · ');
  const canImport = Boolean(onInspect && (previewUrl || previewId)) && !stagingImport;

  const handleImportClick = async () => {
    if (!onInspect || stagingImport) return;
    if (!previewUrl && !previewId) return;
    setStagingImport(true);
    try {
      const inspection = await stageMarketSkillImport({
        ...(previewUrl ? { url: previewUrl } : {}),
        ...(itemSubpath ? { subpath: itemSubpath } : {}),
        ...(previewId ? { preview_id: previewId } : {}),
        name: item.name,
        format: item.format,
        digest: item.digest,
        logoPng: captureLogoRef.current(logoRef.current),
      });
      if (!mountedRef.current) return;
      onInspect(inspection, { id: source.id, name: source.name, homepage: source.homepage });
    } catch (err) {
      if (!mountedRef.current) return;
      appToast.error(tRef.current('market.failedImport'), getErrorMessage(err));
    } finally {
      if (mountedRef.current) setStagingImport(false);
    }
  };

  return (
    <div
      data-market-skill-detail="true"
      data-market-preview-mode={previewMode ?? undefined}
      className="zv-detail-enter flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      <header
        data-market-skill-detail-header="true"
        className="zv-header-bar shrink-0 space-y-2 border-b border-[var(--zv-header-border)] px-5 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-[min(100%,14rem)] flex-1 flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-detail-back="true"
              onClick={handleBack}
              className="h-7 shrink-0 rounded-[7px] px-2 text-[0.71875rem]"
            >
              <ArrowLeft className={CARD_ICON_CLS} />
              <span>{t('common.back')}</span>
            </Button>

            <CatalogLogo preview={item} imageRef={logoRef} url={item.logo} tileSize="card" />

            <h2
              data-detail-title="true"
              className="min-w-0 max-w-full truncate font-sans text-[0.9375rem] font-semibold text-foreground"
            >
              {item.name}
            </h2>

            {categoryLabel ? (
              <span
                data-market-detail-category={item.category}
                className="inline-flex h-[20px] shrink-0 items-center rounded-[5px] bg-card-outer px-1.5 text-[11px] font-medium text-ink-2"
              >
                {categoryLabel}
              </span>
            ) : null}

            {authorLicense ? (
              <span className="min-w-0 max-w-[16rem] truncate text-[12px] text-ink-3">
                {authorLicense}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              disabled={!canImport}
              data-market-detail-import="true"
              onClick={() => void handleImportClick()}
              className="h-7 rounded-[7px]"
            >
              <DownloadSimple className={CARD_ICON_CLS} />
              <span>
                {stagingImport
                  ? t('skills.market.detail.stagingImport')
                  : t('skills.common.adoptToLibrary')}
              </span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <MarketOrigin marketUrl={item.marketUrl} sourceUrl={item.source} source={source} full />
          <MarketStatsStrip stats={item.stats} />
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {previewStatus === 'loading' ? (
          <div
            data-market-detail-loading="true"
            className="flex min-h-0 flex-1 flex-col md:flex-row"
          >
            <aside className="flex shrink-0 flex-col gap-2 border-b border-border bg-card-subtle p-4 md:w-[236px] md:border-r md:border-b-0">
              {TREE_SKELETONS.map((cls) => (
                <div key={cls} className={`${cls} animate-pulse rounded-[6px] bg-secondary`} />
              ))}
            </aside>
            <section className="flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
              {item.description ? (
                <p className="max-w-3xl text-[13.5px] leading-relaxed text-ink-2">
                  {item.description}
                </p>
              ) : null}
              <p role="status" className="text-[12.5px] text-ink-3">
                {t('skills.market.detail.loadingFiles')}
              </p>
              <div className="max-w-2xl space-y-2.5">
                {BODY_SKELETONS.map((cls) => (
                  <div key={cls} className={`${cls} animate-pulse rounded-[5px] bg-secondary`} />
                ))}
              </div>
            </section>
          </div>
        ) : previewStatus === 'ready' && files.length > 0 ? (
          <SkillFileWorkbench
            files={fileEntries}
            totalSizeBytes={totalSizeBytes}
            activeFilePath={activeFilePath}
            activeFileContent={activeLoaded?.content ?? ''}
            activeFileIsBinary={activeLoaded ? activeLoaded.isBinary : undefined}
            activeFileIsTooLarge={activeLoaded ? activeLoaded.isTooLarge : undefined}
            activeFileLoadError={activeLoaded?.loadError}
            readOnly
            allowCreateFile={false}
            loadingContent={loadingFile}
            onSelectFile={(nextPath) => {
              setActiveFilePath(nextPath);
              setFileReadAttempt(0);
            }}
            onRetryLoadFile={() => setFileReadAttempt((n) => n + 1)}
            className="min-h-0 flex-1"
          />
        ) : (
          <div
            data-market-detail-manual-git={
              previewStatus === 'manual_git_required' ? 'true' : undefined
            }
            data-market-detail-fallback={
              previewStatus !== 'manual_git_required' ? 'true' : undefined
            }
            className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6"
          >
            <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
              <div className="rounded-[10px] bg-card-outer p-4">
                <p className="text-[13.5px] leading-relaxed text-foreground">
                  {item.description || t('skills.market.detail.sourceFallbackDesc')}
                </p>
              </div>
              {previewStatus === 'manual_git_required' ? (
                <div className="flex flex-col items-start gap-2.5 rounded-[10px] border border-border bg-card-subtle px-4 py-3.5 text-[13px] text-ink-2">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
                    <span>{t('skills.market.detail.manualGitTitle')}</span>
                  </div>
                  <p className="text-[12.5px] text-ink-3">
                    {t('skills.market.detail.manualGitDesc')}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-market-detail-load-preview="true"
                    onClick={() =>
                      setPreviewReq((prev) => ({ seq: prev.seq + 1, forceGitClone: true }))
                    }
                  >
                    <FolderOpen className={CARD_ICON_CLS} />
                    <span>{t('skills.market.detail.loadFilePreview')}</span>
                  </Button>
                </div>
              ) : authorLicense || categoryLabel ? (
                <div className="flex flex-wrap items-center gap-2 rounded-[10px] bg-card-subtle px-4 py-3 text-[12.5px] text-ink-2">
                  {categoryLabel ? (
                    <span className="inline-flex h-[20px] items-center rounded-[5px] bg-canvas px-1.5 text-[11px] font-medium text-ink-2">
                      {categoryLabel}
                    </span>
                  ) : null}
                  {authorLicense ? <span>{authorLicense}</span> : null}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

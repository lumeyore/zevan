import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import { ProjectRootInput } from '@/components/project-root-input';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { createProject } from '@/lib/api';
import { getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { DEFAULT_ROUTE_COLOR_HEX } from '@/lib/palette';
import { appToast } from '@/lib/toast';

const LazyRouteColorPicker = lazy(() =>
  import('@/components/route-color-picker').then((m) => ({ default: m.RouteColorPicker })),
);
const LazyRouteColorPreviewTag = lazy(() =>
  import('@/components/route-color-picker').then((m) => ({ default: m.RouteColorPreviewTag })),
);

export interface OverviewRegisterProjectDialogProps {
  projectId: string | null;
  initialColor: string;
  onClose: () => void;
  onRegistered: (projectId: string) => void;
}

/** Quick-registration dialog triggered from unregistered project notices on Overview. */
export function OverviewRegisterProjectDialog({
  projectId,
  initialColor,
  onClose,
  onRegistered,
}: OverviewRegisterProjectDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  const [rootError, setRootError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [color, setColor] = useState<string>(initialColor || DEFAULT_ROUTE_COLOR_HEX);
  const [state, setState] = useState<ButtonState>('idle');

  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const registeringRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      registeringRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    setName('');
    setRoot('');
    setRootError(null);
    setNote('');
    setColor(initialColor || DEFAULT_ROUTE_COLOR_HEX);
    setState('idle');
    registeringRef.current = false;
  }, [projectId, initialColor]);

  if (!projectId) return null;

  const closeDialog = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    registeringRef.current = false;
    setState('idle');
    onClose();
  };

  const handleSubmit = async () => {
    if (registeringRef.current || state === 'loading' || state === 'success') return;
    if (!root.trim()) {
      setRootError(t('overview.page.projectRootRequired'));
      return;
    }
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    registeringRef.current = true;
    setRootError(null);
    setState('loading');
    const targetId = projectId;
    try {
      await createProject({
        id: targetId,
        name: name.trim(),
        root: root.trim(),
        note: note.trim() || null,
        color,
      });
      if (!mountedRef.current) return;
      setState('success');
      appToast.success(t('overview.page.projectAdded', { id: targetId }));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        registeringRef.current = false;
        if (!mountedRef.current) return;
        setState('idle');
        setNote('');
        onRegistered(targetId);
      }, 450);
    } catch (err: unknown) {
      registeringRef.current = false;
      if (!mountedRef.current) return;
      setState('error');
      appToast.error(t('overview.page.projectAddFailed'), getErrorMessage(err));
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setState('idle');
      }, 1500);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && closeDialog()}>
      <DialogContent className="w-[min(92vw,468px)] max-w-[468px] overflow-visible">
        <DialogHeader>
          <DialogTitle>{t('overview.page.registerTitle', { id: projectId })}</DialogTitle>
          <DialogDescription>
            {t('overview.page.registerDescPrefix')}{' '}
            <code className="font-mono">projects/{projectId}.json</code>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-1">
          <div className="space-y-1.5">
            <Label>{t('overview.page.displayNameLabel')}</Label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('overview.page.displayNamePlaceholder', {
                fallback: projectId || t('overview.page.projectIdFallback'),
              })}
            />
          </div>
          <div className="space-y-1.5">
            <Label required>{t('overview.page.projectRootLabel')}</Label>
            <ProjectRootInput
              value={root}
              error={Boolean(rootError)}
              onChange={(nextRoot) => {
                setRoot(nextRoot);
                if (rootError) setRootError(null);
              }}
              placeholder={t('overview.page.projectRootPlaceholder')}
            />
            <FieldError message={rootError} />
          </div>
          <div className="space-y-1.5">
            <Label>{t('overview.page.noteLabel')}</Label>
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t('overview.page.notePlaceholder')}
            />
          </div>
          <div className="space-y-1.5">
            <Suspense fallback={null}>
              <div className="flex items-center justify-between gap-2">
                <Label>{t('overview.page.routeColorLabel')}</Label>
                <LazyRouteColorPreviewTag
                  color={color}
                  label={t('overview.topology.projectTag', {
                    name: name.trim() || projectId || t('overview.page.sampleProjectFallback'),
                  })}
                />
              </div>
              <LazyRouteColorPicker value={color} onChange={setColor} />
            </Suspense>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={closeDialog}>
            {t('common.cancel')}
          </Button>
          <StatefulButton
            size="sm"
            state={state}
            loadingText={t('overview.page.addingBtn')}
            successText={t('overview.page.addedBtn')}
            errorText={t('common.retry')}
            onClick={() => void handleSubmit()}
          >
            {t('overview.page.saveAndOpenProject')}
          </StatefulButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TranslateFn } from '@/lib/i18n';
import { clearPageCache } from '@/lib/page-cache';
import type { SkillExternalPreviewProps } from './SkillDetailView';
import {
  buildEffectiveExternalPreview,
  executeExternalAdopt,
  resolveVisibleExternalLocations,
  type SkillExternalDetailTab,
} from './SkillExternalDetail';
import type { ExternalSkillLocationItem } from './SkillExternalLocationsTab';
import type { PendingLeaveAction } from './skill-detail-confirm';
import { normalizeSkillDirPath } from './skill-helpers';

export interface UseExternalSkillPreviewParams {
  externalPreview: SkillExternalPreviewProps | null;
  hasUnsavedChanges: () => boolean;
  clearDraftDirty: () => void;
  executeBack: () => void;
  setPendingLeave: (next: PendingLeaveAction | null) => void;
  bumpFileResetSeq: () => void;
  onChanged?: () => void;
  t: TranslateFn;
}

/** Coordinates active location selection, Files/Locations tabs, removal updates, and adoption for unmanaged skills */
export function useExternalSkillPreview({
  externalPreview,
  hasUnsavedChanges,
  clearDraftDirty,
  executeBack,
  setPendingLeave,
  bumpFileResetSeq,
  onChanged,
  t,
}: UseExternalSkillPreviewParams) {
  const [externalTab, setExternalTab] = useState<SkillExternalDetailTab>('files');
  const [selectedExternalPath, setSelectedExternalPath] = useState<string | null>(null);
  const [removedExternalPaths, setRemovedExternalPaths] = useState<Set<string>>(() => new Set());
  const [adoptTargetOverride, setAdoptTargetOverride] = useState<ExternalSkillLocationItem | null>(
    null,
  );
  const [adopting, setAdopting] = useState(false);
  const [adoptConfirmOpen, setAdoptConfirmOpen] = useState(false);
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [installModalOpen, setInstallModalOpen] = useState(false);

  const rootDirPath = externalPreview?.dirPath ?? null;
  const sharedDirLabel = t('skills.common.sharedDir');

  useEffect(() => {
    void rootDirPath;
    setExternalTab('files');
    setSelectedExternalPath(null);
    setRemovedExternalPaths(new Set());
    setAdoptTargetOverride(null);
    setAdoptConfirmOpen(false);
    setCompareModalOpen(false);
    setInstallModalOpen(false);
  }, [rootDirPath]);

  const visibleLocations = useMemo(
    () => resolveVisibleExternalLocations(externalPreview, removedExternalPaths, sharedDirLabel),
    [externalPreview, removedExternalPaths, sharedDirLabel],
  );

  const effectivePreview = useMemo(
    () =>
      buildEffectiveExternalPreview(
        externalPreview,
        visibleLocations,
        selectedExternalPath,
        sharedDirLabel,
      ),
    [externalPreview, selectedExternalPath, sharedDirLabel, visibleLocations],
  );

  const requestExternalTabChange = useCallback(
    (nextTab: SkillExternalDetailTab) => {
      if (nextTab === externalTab) return;
      if (hasUnsavedChanges()) {
        setPendingLeave({ type: 'externalTab', tab: nextTab });
        return;
      }
      setExternalTab(nextTab);
    },
    [externalTab, hasUnsavedChanges, setPendingLeave],
  );

  const handleAdoptExternal = useCallback(
    (hasConflict: boolean, options?: { variantNote?: string }) => {
      if (!effectivePreview || adopting) return;
      if (hasConflict && !options?.variantNote?.trim()) {
        setAdoptConfirmOpen(true);
        return;
      }
      const targetPreview = adoptTargetOverride
        ? { ...effectivePreview, dirPath: adoptTargetOverride.path }
        : effectivePreview;
      void executeExternalAdopt({
        preview: targetPreview,
        hasConflict,
        variantNote: options?.variantNote,
        setAdopting,
        onSuccess: () => {
          setAdoptTargetOverride(null);
          setAdoptConfirmOpen(false);
          onChanged?.();
        },
        t,
      });
    },
    [adoptTargetOverride, adopting, effectivePreview, onChanged, t],
  );

  const handleSelectLocation = useCallback(
    (loc: ExternalSkillLocationItem) => {
      if (loc.isDanglingLink) return;
      if (hasUnsavedChanges()) {
        setPendingLeave({ type: 'switchExternalLocation', path: loc.path });
        return;
      }
      setSelectedExternalPath(loc.path);
      setExternalTab('files');
      bumpFileResetSeq();
    },
    [bumpFileResetSeq, hasUnsavedChanges, setPendingLeave],
  );

  const handleLocationRemoved = useCallback(
    (removedPath: string) => {
      if (!effectivePreview) return;
      const norm = normalizeSkillDirPath(removedPath);
      const remaining = visibleLocations.filter((loc) => normalizeSkillDirPath(loc.path) !== norm);
      setRemovedExternalPaths((prev) => new Set(prev).add(norm));
      clearPageCache('skills:');
      onChanged?.();
      if (remaining.length === 0) {
        clearDraftDirty();
        executeBack();
        return;
      }
      if (normalizeSkillDirPath(effectivePreview.dirPath) === norm) {
        const nextLoc = remaining.find((loc) => !loc.isDanglingLink) ?? remaining[0];
        clearDraftDirty();
        setSelectedExternalPath(nextLoc.path);
        bumpFileResetSeq();
      }
    },
    [bumpFileResetSeq, clearDraftDirty, effectivePreview, executeBack, onChanged, visibleLocations],
  );

  return {
    externalTab,
    setExternalTab,
    setSelectedExternalPath,
    visibleLocations,
    effectivePreview,
    adoptTargetOverride,
    setAdoptTargetOverride,
    adopting,
    adoptConfirmOpen,
    setAdoptConfirmOpen,
    compareModalOpen,
    setCompareModalOpen,
    installModalOpen,
    setInstallModalOpen,
    requestExternalTabChange,
    handleAdoptExternal,
    handleSelectLocation,
    handleLocationRemoved,
  };
}

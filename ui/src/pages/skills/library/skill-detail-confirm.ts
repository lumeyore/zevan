import type { TranslateFn } from '@/lib/i18n';
import type { SkillSummaryDto } from '@/lib/skills-api';
import type { SkillLibraryDetailTab } from './SkillDetailView';
import type { SkillFileReplacement } from './use-skill-file-editor';

export type PendingLeaveAction =
  | { type: 'back' }
  | { type: 'tab'; tab: SkillLibraryDetailTab }
  | { type: 'externalTab'; tab: 'files' | 'locations' }
  | { type: 'switchExternalLocation'; path: string }
  | { type: 'deleteFile'; path: string }
  | SkillFileReplacement;

export interface DetailConfirmSpec {
  onOpenChange: (nextOpen: boolean) => void;
  title: string;
  description: string;
  confirmText: string;
  cancelText?: string;
  busy?: boolean;
  onConfirm: () => void;
}

/** Resolves the highest-priority confirmation dialog spec for `SkillDetailView` */
export function resolveSkillDetailConfirmSpec(input: {
  skill: SkillSummaryDto;
  deleteSkillOpen: boolean;
  deleteSkillBusy: boolean;
  deleteFileTarget: string | null;
  deleteFileBusy: boolean;
  confirmPull: { checkedContentHash?: string } | null;
  updatingGit: boolean;
  pendingLeave: PendingLeaveAction | null;
  setDeleteSkillOpen: (open: boolean) => void;
  setDeleteFileTarget: (path: string | null) => void;
  setConfirmPull: (next: { checkedContentHash?: string } | null) => void;
  setPendingLeave: (next: PendingLeaveAction | null) => void;
  onConfirmDeleteSkill: () => void;
  onConfirmDeleteFile: () => void;
  onConfirmPull: (checkedContentHash?: string) => void;
  onConfirmLeave: () => void;
  t: TranslateFn;
}): DetailConfirmSpec | null {
  if (input.deleteSkillOpen) {
    return {
      onOpenChange: input.setDeleteSkillOpen,
      title: input.t('skills.library.deleteConfirmTitle', { name: input.skill.dirName }),
      description:
        input.skill.installs.length > 0
          ? input.t('skills.library.deleteConfirmDesc', {
              count: input.skill.installs.length,
            })
          : input.t('skills.library.deleteConfirmDescNoInstalls'),
      confirmText: input.t('skills.common.deleteSkill'),
      busy: input.deleteSkillBusy,
      onConfirm: input.onConfirmDeleteSkill,
    };
  }

  if (input.deleteFileTarget !== null) {
    return {
      onOpenChange: (nextOpen) => {
        if (!nextOpen) input.setDeleteFileTarget(null);
      },
      title: input.t('skills.detail.deleteFileTitle', { path: input.deleteFileTarget }),
      description: input.t('skills.detail.deleteFileDesc'),
      confirmText: input.t('skills.detail.deleteFileBtn'),
      busy: input.deleteFileBusy,
      onConfirm: input.onConfirmDeleteFile,
    };
  }

  if (input.confirmPull !== null) {
    const hash = input.confirmPull.checkedContentHash;
    return {
      onOpenChange: (nextOpen) => {
        if (!nextOpen && !input.updatingGit) input.setConfirmPull(null);
      },
      title: input.t(
        hash ? 'skills.detail.pullLocalEditsTitle' : 'skills.detail.unsavedLeaveTitle',
      ),
      description: input.t(
        hash ? 'skills.detail.pullLocalEditsDesc' : 'skills.detail.pullUnsavedEditsDesc',
      ),
      confirmText: input.t('skills.detail.pullLocalEditsConfirm'),
      busy: input.updatingGit,
      onConfirm: () => input.onConfirmPull(hash),
    };
  }

  if (input.pendingLeave !== null) {
    const isReplace = input.pendingLeave.type === 'replaceFile';
    return {
      onOpenChange: (nextOpen) => {
        if (!nextOpen) input.setPendingLeave(null);
      },
      title: input.t(
        isReplace ? 'skills.detail.fileChangedTitle' : 'skills.detail.unsavedLeaveTitle',
      ),
      description: input.t(
        isReplace ? 'skills.detail.fileChangedDesc' : 'skills.detail.unsavedLeaveDesc',
      ),
      confirmText: input.t(
        isReplace ? 'skills.detail.fileChangedConfirmBtn' : 'skills.files.discardConfirm',
      ),
      cancelText: isReplace ? undefined : input.t('skills.files.discardCancel'),
      onConfirm: input.onConfirmLeave,
    };
  }

  return null;
}

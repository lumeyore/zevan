import { Code, Copy, DotsThree, Folders, PencilSimple, Trash } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useFloatingPopover } from '@/components/token-row-controls';
import { getPopoverMotionProps, resolvePopoverTransformOrigin } from '@/components/ui/overlays';
import type { ProjectSummary } from '@/lib/api';
import { useI18n } from '@/lib/i18n';

export interface ProjectActionMenuProps {
  project: ProjectSummary;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onOpenDetail: () => void;
  onEdit: () => void;
  onIsolatedAccess: () => void;
  onCopyIsolatedUrl: () => void;
  onDelete: () => void;
}

const MENU_ITEM_CLS =
  'flex w-full cursor-pointer items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-none';

/** Borderless ghost overflow menu exposing all project browse actions */
export function ProjectActionMenu({
  project,
  open,
  onOpenChange,
  onOpenDetail,
  onEdit,
  onIsolatedAccess,
  onCopyIsolatedUrl,
  onDelete,
}: ProjectActionMenuProps) {
  const { t } = useI18n();
  const reduce = useReducedMotion();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useFloatingPopover({
    open,
    onClose: () => onOpenChange(false),
    triggerRef,
    panelRef: menuRef,
    placement: 'bottom-end',
    offsetPx: 5,
    strategy: 'fixed',
  });

  const runAction = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    onOpenChange(false);
    fn();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-project-more-trigger={project.id}
        aria-label={t('tokens.row.moreActionsAria')}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          onOpenChange(!open);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.stopPropagation();
          }
        }}
        className="zv-ghost-icon-btn grid h-6 w-6 shrink-0 cursor-pointer place-items-center rounded-[5px] border-0 bg-transparent text-ink-3 transition-colors hover:bg-black/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-white/[0.08]"
      >
        <DotsThree weight="bold" className="size-4" />
      </button>

      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence onExitComplete={() => setCoords(null)}>
            {open && (
              <motion.div
                key={`project-more-menu-${project.id}`}
                ref={menuRef}
                role="menu"
                data-project-more-menu={project.id}
                onClick={(e) => e.stopPropagation()}
                {...getPopoverMotionProps(reduce, Boolean(coords))}
                style={{
                  position: 'fixed',
                  left: coords ? `${coords.x}px` : 0,
                  top: coords ? `${coords.y}px` : 0,
                  visibility: coords ? 'visible' : 'hidden',
                  transformOrigin: resolvePopoverTransformOrigin(coords?.placement ?? 'bottom-end'),
                }}
                className="z-50 w-max min-w-44 max-w-[18rem] rounded-[10px] border border-border-strong bg-popover p-1 text-popover-foreground shadow-[0_12px_28px_-8px_rgba(15,23,42,0.2)] dark:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.62)]"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={runAction(onOpenDetail)}
                  className={MENU_ITEM_CLS}
                >
                  <Folders className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('projects.list.menuOpenDetail')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={runAction(onEdit)}
                  className={MENU_ITEM_CLS}
                >
                  <PencilSimple className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('projects.list.menuEdit')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={runAction(onIsolatedAccess)}
                  className={MENU_ITEM_CLS}
                >
                  <Code className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('projects.list.menuIsolatedAccess')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={runAction(onCopyIsolatedUrl)}
                  className={MENU_ITEM_CLS}
                >
                  <Copy className="size-3.5 shrink-0 text-ink-2" />
                  <span>{t('projects.list.menuCopyIsolatedUrl')}</span>
                </button>
                <div className="my-1 h-px bg-border" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={runAction(onDelete)}
                  className="flex w-full cursor-pointer items-center gap-2 whitespace-nowrap rounded-[6px] px-2.5 py-1.5 text-left text-[0.75rem] font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:bg-destructive/10 focus-visible:outline-none"
                >
                  <Trash className="size-3.5 shrink-0" />
                  <span>{t('projects.list.menuDelete')}</span>
                </button>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}

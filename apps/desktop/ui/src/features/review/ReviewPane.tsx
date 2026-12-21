import { t } from "@/lib/i18n";
import { SectionHeading } from "@/components/common";
import { ApprovalsPane } from "@/features/tools/ApprovalsPane";
import { ChangesPanel } from "@/features/files/ChangesPanel";

/**
 * The review tab: pending decisions to make and the workspace changes those
 * decisions apply to. Both pieces already exist as panes, so the tab composes
 * them instead of duplicating approval or git logic.
 */
export function ReviewPane() {
  return (
    <div className="stable-scroll min-h-0 flex-1 overflow-y-auto p-3">
      <div className="flex flex-col gap-5">
        <section className="flex min-w-0 flex-col gap-2">
          <SectionHeading>{t("承認待ち")}</SectionHeading>
          <ApprovalsPane location="drawer" />
        </section>
        <section className="flex min-w-0 flex-col gap-2">
          <SectionHeading>{t("変更")}</SectionHeading>
          <ChangesPanel embedded />
        </section>
      </div>
    </div>
  );
}

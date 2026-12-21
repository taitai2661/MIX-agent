// macOS Live Activity UI for the aggregate MIX-agent Run status.
//
// The primary closure is the expanded menu bar presentation on macOS. Compact
// presentations on Macs without a Dynamic Island come from the compact
// leading/trailing builders; Macs with one also use the Dynamic Island
// regions defined below.
import ActivityKit
import SwiftUI
import WidgetKit

@main
struct MIXAgentLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        MIXAgentRunActivityWidget()
    }
}

struct MIXAgentRunActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RunActivityAttributes.self) { context in
            ExpandedActivityView(
                state: context.state,
                isStale: context.isStale
            )
            .activityBackgroundTint(Color.primary.opacity(0.06))
            .widgetURL(primaryURL(for: context.state))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    StatusGlyph(state: context.state, size: 18)
                        .padding(.leading, 2)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(summaryText(context.state, language: context.state.language))
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                        .padding(.trailing, 2)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(primaryRun(context.state)?.phaseLabel ?? "MIX-agent")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    DynamicIslandRunsView(state: context.state)
                }
            } compactLeading: {
                StatusGlyph(state: context.state, size: 14)
            } compactTrailing: {
                Text(compactCount(context.state))
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .widgetURL(primaryURL(for: context.state))
            } minimal: {
                StatusGlyph(state: context.state, size: 14)
            }
        }
    }
}

private struct ExpandedActivityView: View {
    let state: RunActivityAttributes.ContentState
    let isStale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                StatusGlyph(state: state, size: 13)
                Text("MIX-agent")
                    .font(.caption.weight(.semibold))
                Spacer(minLength: 8)
                Text(summaryText(state, language: state.language))
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if isStale {
                Text(staleText(state.language))
                    .font(.caption2)
                    .foregroundStyle(.orange)
            }

            if state.runs.isEmpty {
                Text(state.language == "ja" ? "実行中のタスクはありません" : "No active runs")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(state.runs) { run in
                    RunRowView(run: run, language: state.language)
                }
            }

            if let url = primaryURL(for: state) {
                Link(destination: url) {
                    Text(openText(state.language))
                        .font(.caption2.weight(.medium))
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minWidth: 250, maxWidth: 360, alignment: .leading)
    }
}

private struct RunRowView: View {
    let run: RunActivityRow
    let language: String

    var body: some View {
        HStack(alignment: .top, spacing: 7) {
            PhaseGlyph(phase: run.phase)
                .font(.caption2)
                .frame(width: 14, height: 16)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(run.title.isEmpty ? untitledText(language) : run.title)
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(run.phaseLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(phaseColor(run.phase))
                        .lineLimit(1)
                }
                if !run.detail.isEmpty {
                    Text(run.detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if run.todoTotal > 0 {
                    ProgressView(
                        value: Double(run.todoDone),
                        total: Double(max(run.todoTotal, 1))
                    )
                    .progressViewStyle(.linear)
                    .tint(phaseColor(run.phase))
                    .frame(maxWidth: 150)
                }
            }
        }
        .contentShape(Rectangle())
        .widgetURL(runURL(run.runId))
    }
}

private struct DynamicIslandRunsView: View {
    let state: RunActivityAttributes.ContentState

    var body: some View {
        if let run = primaryRun(state) {
            VStack(alignment: .leading, spacing: 3) {
                Text(run.title.isEmpty ? untitledText(state.language) : run.title)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                if !run.detail.isEmpty {
                    Text(run.detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if run.todoTotal > 0 {
                    ProgressView(
                        value: Double(run.todoDone),
                        total: Double(max(run.todoTotal, 1))
                    )
                    .progressViewStyle(.linear)
                    .tint(phaseColor(run.phase))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .widgetURL(runURL(run.runId))
        } else {
            Text(state.language == "ja" ? "待機中" : "Idle")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }
}

private struct StatusGlyph: View {
    let state: RunActivityAttributes.ContentState
    let size: CGFloat

    var body: some View {
        let phase = overallPhase(state)
        Image(systemName: symbolName(phase))
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(phaseColor(phase))
            .font(.system(size: size, weight: .semibold))
            .accessibilityLabel(Text(accessibilityText(state)))
    }
}

private struct PhaseGlyph: View {
    let phase: String

    var body: some View {
        Image(systemName: symbolName(phase))
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(phaseColor(phase))
    }
}

private func overallPhase(_ state: RunActivityAttributes.ContentState) -> String {
    if let attention = state.runs.first(where: { isAttentionPhase($0.phase) }) {
        return attention.phase
    }
    return state.runs.first?.phase ?? "idle"
}

private func isAttentionPhase(_ phase: String) -> Bool {
    phase == "waiting_approval"
        || phase == "waiting_question"
        || phase == "budget_extension_pending"
}

private func symbolName(_ phase: String) -> String {
    switch phase {
    case "waiting_approval", "waiting_question", "budget_extension_pending":
        return "exclamationmark.triangle.fill"
    case "running_tool":
        return "wrench.and.screwdriver.fill"
    case "thinking", "generating":
        return "brain.head.profile"
    case "queued":
        return "circle.dotted"
    case "completed":
        return "checkmark.circle.fill"
    case "failed":
        return "xmark.octagon.fill"
    case "cancelled", "interrupted":
        return "stop.circle.fill"
    default:
        return "circle.fill"
    }
}

private func phaseColor(_ phase: String) -> Color {
    if isAttentionPhase(phase) {
        return .orange
    }
    switch phase {
    case "completed":
        return .green
    case "failed":
        return .red
    case "cancelled", "interrupted":
        return .secondary
    case "idle":
        return .secondary
    default:
        return .accentColor
    }
}

private func primaryRun(
    _ state: RunActivityAttributes.ContentState
) -> RunActivityRow? {
    if let primaryID = state.primaryRunId,
       let match = state.runs.first(where: { $0.runId == primaryID }) {
        return match
    }
    return state.runs.first
}

private func compactCount(_ state: RunActivityAttributes.ContentState) -> String {
    let total = state.attentionCount + state.runningCount
    if state.attentionCount > 0 {
        return "!\(state.attentionCount)"
    }
    return "\(max(total, state.runs.count))"
}

private func summaryText(
    _ state: RunActivityAttributes.ContentState,
    language: String
) -> String {
    if state.runningCount == 0 && state.attentionCount == 0 {
        return language == "ja" ? "待機中" : "Idle"
    }
    var parts: [String] = []
    if state.runningCount > 0 {
        parts.append(
            language == "ja" ? "実行中 \(state.runningCount)" : "\(state.runningCount) running"
        )
    }
    if state.attentionCount > 0 {
        parts.append(
            language == "ja"
                ? "要対応 \(state.attentionCount)"
                : "\(state.attentionCount) need attention"
        )
    }
    return parts.joined(separator: " · ")
}

private func accessibilityText(_ state: RunActivityAttributes.ContentState) -> String {
    "MIX-agent — \(summaryText(state, language: state.language))"
}

private func staleText(_ language: String) -> String {
    language == "ja" ? "情報が古くなっています" : "Status may be out of date"
}

private func openText(_ language: String) -> String {
    language == "ja" ? "開く" : "Open"
}

private func untitledText(_ language: String) -> String {
    language == "ja" ? "無題のスレッド" : "Untitled thread"
}

private func runURL(_ runID: String) -> URL? {
    guard UUID(uuidString: runID) != nil else { return nil }
    return URL(string: "mix-agent-desktop://run/\(runID)")
}

private func primaryURL(
    for state: RunActivityAttributes.ContentState
) -> URL? {
    guard let run = primaryRun(state) else { return nil }
    return runURL(run.runId)
}

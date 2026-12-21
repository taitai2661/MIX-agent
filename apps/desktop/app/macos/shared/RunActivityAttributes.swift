// Shared between the Swift bridge linked into the Tauri binary and the
// WidgetKit extension that renders the Live Activity. Both sides decode the
// same JSON shape produced by `live_activity::model` on the Rust side.
import ActivityKit
import Foundation

struct RunActivityRow: Codable, Hashable, Identifiable {
    let runId: String
    let title: String
    let phase: String
    let phaseLabel: String
    let detail: String
    let todoDone: Int
    let todoTotal: Int

    var id: String { runId }
}

struct RunActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let schemaVersion: Int
        let language: String
        let runningCount: Int
        let attentionCount: Int
        let primaryRunId: String?
        let runs: [RunActivityRow]
    }

    // Static for the lifetime of one Activity. All mutable display data lives
    // in ContentState so updating it does not require ending the Activity.
    let schemaVersion: Int
}

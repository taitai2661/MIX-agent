// C ABI consumed by `apps/desktop/app/src/live_activity/bridge.rs`.
//
// The Tauri app is a Rust binary, so there is no Swift app target to call
// ActivityKit from. This file is compiled into a static library and linked
// into the Rust executable. Availability is gated at runtime so the same
// binary still launches on macOS versions before 27.3.
import ActivityKit
import AppKit
import Foundation

private let extensionBundleName = "MIXAgentLiveActivityExtension.appex"

@_cdecl("mix_la_availability")
public func mixLaAvailability() -> Int32 {
    if #available(macOS 27.3, *) {
        guard extensionIsEmbedded() else { return 0 }
        return ActivityAuthorizationInfo().areActivitiesEnabled ? 2 : 1
    }
    return -1
}

@_cdecl("mix_la_active_count")
public func mixLaActiveCount() -> Int32 {
    if #available(macOS 27.3, *) {
        return Int32(
            Activity<RunActivityAttributes>.activities
                .filter { $0.activityState == .active }
                .count
        )
    }
    return 0
}

private let appActiveLock = NSLock()
private var appActiveCache: Int32 = 0
private var appActiveObserverInstalled = false

@MainActor
private func refreshAppActive() {
    let active: Int32 = NSApplication.shared.isActive ? 1 : 0
    appActiveLock.lock()
    appActiveCache = active
    appActiveLock.unlock()
}

@MainActor
private func installAppActiveObserver() {
    refreshAppActive()
    NotificationCenter.default.addObserver(
        forName: NSApplication.didBecomeActiveNotification,
        object: nil,
        queue: .main
    ) { _ in
        Task { @MainActor in refreshAppActive() }
    }
    NotificationCenter.default.addObserver(
        forName: NSApplication.didResignActiveNotification,
        object: nil,
        queue: .main
    ) { _ in
        Task { @MainActor in refreshAppActive() }
    }
}

/// Returns the cached frontmost state without waiting on the main thread. A
/// blocking `DispatchQueue.main.sync` here could deadlock whenever the caller
/// holds a lock the main thread is trying to acquire (for example the Settings
/// status poll). The cache is refreshed on the main actor at launch and on
/// every activation/resignation notification.
@_cdecl("mix_la_app_active")
public func mixLaAppActive() -> Int32 {
    if Thread.isMainThread {
        return NSApplication.shared.isActive ? 1 : 0
    }
    var install = false
    appActiveLock.lock()
    if !appActiveObserverInstalled {
        appActiveObserverInstalled = true
        install = true
    }
    let active = appActiveCache
    appActiveLock.unlock()
    if install {
        DispatchQueue.main.async {
            Task { @MainActor in installAppActiveObserver() }
        }
    }
    return active
}

/// Create or update the single aggregate Live Activity from a JSON-encoded
/// `RunActivityAttributes.ContentState`. Returns 0 when queued, -1 when the OS
/// cannot support Live Activities. ActivityKit's calls are asynchronous; the
/// work is handed to the main actor so calls are serialised in order.
@_cdecl("mix_la_sync")
public func mixLaSync(_ stateJSON: UnsafePointer<CChar>?, _ staleSeconds: Double) -> Int32 {
    guard #available(macOS 27.3, *) else { return -1 }
    guard let stateJSON else { return -1 }
    let raw = String(cString: stateJSON)
    guard let data = raw.data(using: .utf8) else { return -1 }
    do {
        let state = try JSONDecoder().decode(
            RunActivityAttributes.ContentState.self,
            from: data
        )
        Task { @MainActor in
            await LiveActivityController.shared.sync(state: state, staleSeconds: staleSeconds)
        }
        return 0
    } catch {
        NSLog("MIX-agent Live Activity: invalid state payload: \(error)")
        return -1
    }
}

/// End the aggregate Live Activity. `stateJSON` may be null to end without a
/// final presentation. A non-positive `dismissalSeconds` dismisses immediately.
@_cdecl("mix_la_end")
public func mixLaEnd(_ stateJSON: UnsafePointer<CChar>?, _ dismissalSeconds: Double) -> Int32 {
    guard #available(macOS 27.3, *) else { return -1 }
    var state: RunActivityAttributes.ContentState?
    if let stateJSON {
        let raw = String(cString: stateJSON)
        if !raw.isEmpty, let data = raw.data(using: .utf8) {
            state = try? JSONDecoder().decode(
                RunActivityAttributes.ContentState.self,
                from: data
            )
        }
    }
    Task { @MainActor in
        await LiveActivityController.shared.end(
            state: state,
            dismissalSeconds: dismissalSeconds
        )
    }
    return 0
}

private func extensionIsEmbedded() -> Bool {
    guard let plugins = Bundle.main.builtInPlugInsURL else { return false }
    let path = plugins.appendingPathComponent(extensionBundleName).path
    return FileManager.default.fileExists(atPath: path)
}

@available(macOS 27.3, *)
@MainActor
private final class LiveActivityController {
    static let shared = LiveActivityController()

    private var current: Activity<RunActivityAttributes>?

    private func content(
        for state: RunActivityAttributes.ContentState,
        staleSeconds: Double
    ) -> ActivityContent<RunActivityAttributes.ContentState> {
        let staleDate = staleSeconds > 0
            ? Date().addingTimeInterval(staleSeconds)
            : nil
        let relevance = Double(state.attentionCount * 100 + state.runningCount * 10 + 1)
        return ActivityContent(
            state: state,
            staleDate: staleDate,
            relevanceScore: relevance
        )
    }

    func sync(state: RunActivityAttributes.ContentState, staleSeconds: Double) async {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let next = content(for: state, staleSeconds: staleSeconds)

        // Reuse an Activity created by an earlier launch of the app, if one is
        // still active, before creating a new one.
        if current?.activityState != .active {
            current = Activity<RunActivityAttributes>.activities.first {
                $0.activityState == .active
            }
        }
        if let current {
            await current.update(next)
            return
        }

        do {
            current = try Activity.request(
                attributes: RunActivityAttributes(schemaVersion: 1),
                content: next,
                pushType: nil
            )
        } catch {
            // Starting requires the app to be in the foreground. The Rust side
            // retries on the next tick / activation, while updates and ending
            // succeeding in the background keep using the existing Activity.
            NSLog("MIX-agent Live Activity: could not start: \(error)")
        }
    }

    func end(
        state: RunActivityAttributes.ContentState?,
        dismissalSeconds: Double
    ) async {
        let final = state.map {
            ActivityContent(
                state: $0,
                staleDate: nil
            )
        }
        let policy: ActivityUIDismissalPolicy
        if dismissalSeconds <= 0 {
            policy = .immediate
        } else {
            policy = .after(Date().addingTimeInterval(dismissalSeconds))
        }
        let activities = Activity<RunActivityAttributes>.activities
        for activity in activities {
            await activity.end(final, dismissalPolicy: policy)
        }
        current = nil
    }
}

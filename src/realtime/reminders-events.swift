import Foundation
import EventKit
import AppKit

let store = EKEventStore()
func emit(_ type: String) {
    let data = try! JSONSerialization.data(withJSONObject: ["type": type])
    FileHandle.standardOutput.write(data + Data([10]))
}
func listen() {
    _ = store.calendars(for: .reminder)
    NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: store, queue: .main) { _ in emit("change") }
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
        store.reset()
        _ = store.calendars(for: .reminder)
        emit("recovery")
    }
    emit("ready")
}
let status = EKEventStore.authorizationStatus(for: .reminder)
if CommandLine.arguments.contains("--check") {
    emit(status == .authorized ? "authorized" : "permission_required")
    exit(status == .authorized ? 0 : 2)
}
if status == .authorized { listen() }
else if status == .notDetermined {
    let completed: (Bool, Error?) -> Void = { granted, _ in
        DispatchQueue.main.async {
            if granted { listen() } else { emit("permission_required"); exit(2) }
        }
    }
    // Dynamic dispatch also builds with older Command Line Tools SDKs.
    let selector = NSSelectorFromString("requestFullAccessToRemindersWithCompletion:")
    if store.responds(to: selector) {
        let block: @convention(block) (Bool, NSError?) -> Void = { granted, error in completed(granted, error) }
        store.perform(selector, with: block)
    } else { store.requestAccess(to: .reminder, completion: completed) }
} else { emit("permission_required"); exit(2) }
RunLoop.main.run()

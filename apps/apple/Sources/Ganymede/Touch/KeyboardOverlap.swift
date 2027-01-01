#if os(iOS)
import UIKit

/// Follows the on-screen keyboard's end frame (ganymede#1241): `changed` is
/// told how many points of `window` the keyboard covers, 0 as it hides. The
/// caller keeps the observers and removes them from `center`.
@MainActor
func observeKeyboardOverlap(
    center: NotificationCenter = .default,
    window: @escaping @MainActor @Sendable () -> UIWindow?,
    changed: @escaping @MainActor @Sendable (CGFloat) -> Void
) -> [NSObjectProtocol] {
    let names: [Notification.Name] = [
        UIResponder.keyboardWillShowNotification,
        UIResponder.keyboardWillChangeFrameNotification,
        UIResponder.keyboardWillHideNotification,
    ]
    return names.map { name in
        let hides = name == UIResponder.keyboardWillHideNotification
        return center.addObserver(forName: name, object: nil, queue: .main) { note in
            let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
            MainActor.assumeIsolated {
                if hides {
                    changed(0)
                } else if let frame, let window = window() {
                    // The frame is the screen's.
                    let inWindow = window.convert(frame, from: window.screen.coordinateSpace)
                    changed(PhoneEditingChrome.overlap(keyboard: inWindow, window: window.bounds))
                }
            }
        }
    }
}
#endif

#if os(iOS)
import XCTest

/// A notebook opened from outside the app's folders (#1409), as Files hands
/// it over: it opens in a working copy, and a save reaches the original.
@MainActor
final class IOSOpenedFileUITests: GanymedeUITestCase {
    func testAnEditReachesTheOriginalOnIPadAndIPhone() throws {
        let elsewhere = FileManager.default.temporaryDirectory
            .appendingPathComponent("ganymede-elsewhere-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: elsewhere) }
        let original = try writeNotebook(
            relativePath: "outside.ipynb", in: elsewhere, cells: [codeCell("console.log('outside-cell');")])
        func cellCount() -> Int {
            guard let data = try? Data(contentsOf: original),
                  let notebook = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return 0 }
            return (notebook["cells"] as? [Any])?.count ?? 0
        }

        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        launchApp(extraArguments: ["--uitest-open-file", original.path])
        waitForNotebookOpen(timeout: 35)
        waitForTextInWebView("outside-cell", timeout: 25)

        let addCell = selectedWebView(timeout: 25).buttons
            .matching(NSPredicate(format: "label IN %@", ["Add Code Cell", "Add Cell Below", "Add Cell at End"]))
            .firstMatch
        waitFor(addCell, timeout: 15)
        addCell.tap()
        // Leaving the app saves the page, and the save is written back.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 30) { cellCount() == 2 },
            "The original never got the new cell")
    }
}
#endif

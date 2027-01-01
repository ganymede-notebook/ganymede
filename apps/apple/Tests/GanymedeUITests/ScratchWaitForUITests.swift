import XCTest

// Scratch only (#1619): a wait that times out, to show what printWindows
// prints. Never merged.
#if os(macOS)
@MainActor
final class MacScratchWaitForUITests: MacMachineUITestCase {
    func testAWaitThatTimesOutPrintsTheWindows() throws {
        try putInApp("scratch.ipynb", cells: [codeCell("1")])
        try openOnThisMac("scratch.ipynb")
        waitFor(element("kernel-chip"), timeout: 20)
        waitFor(element("no-such-element"), timeout: 3)
    }
}
#else
@MainActor
final class IOSScratchWaitForUITests: GanymedeUITestCase {
    func testAWaitThatTimesOutPrintsTheWindows() throws {
        try writeNotebook(relativePath: "scratch.ipynb", cells: [codeCell("1")])
        launchApp(openPath: "scratch.ipynb")
        waitForNotebookOpen(timeout: 60)
        waitFor(element("no-such-element"), timeout: 3)
    }
}
#endif

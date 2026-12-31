import XCTest

/// The probe package's form (#1356) on the in-app kernel: it takes typing in
/// the app's web view, sends with Return and with its button, and shows the
/// answer. `apps/web/e2e/probe-form.spec.ts` covers what is saved.
///
/// The cell answers for the API itself, so the test needs no network.
private let apiFormSource = """
import * as probe from "npm:@ganymede-notebook/probe";
globalThis.fetch = async (_url, init) => Response.json({ signed: new Headers(init?.headers).has("authorization") });
const zoo = await probe.openApi({
  openapi: "3.0.3",
  info: { title: "Zoo", version: "1" },
  components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
  security: [{ token: [] }],
  paths: { "/animals": { get: {
    parameters: [{ name: "kind", in: "query", schema: { type: "string" } }],
    responses: { "200": { description: "They came" } },
  } } },
}, { base: "https://zoo.example" });
zoo.form("GET /animals")
"""

@MainActor
private extension GanymedeUITestCase {
    /// Fills in the form and sends it twice. `press` clicks or taps, and `type`
    /// types where the focus is.
    func checkApiForm(press: (XCUIElement) -> Void, type: (XCUIElement, String) -> Void) {
        let web = app.webViews.firstMatch
        let kind = web.textFields["kind"].firstMatch
        if !kind.waitForExistence(timeout: 90) {
            // Whether the kernel started: the chip names its state, and the
            // page tree alone doesn't say whether the cell ran.
            let chip = element("kernel-chip")
            print("==== KERNEL CHIP: " + (chip.exists ? "\(chip.label) | \(chip.value ?? "")" : "none"))
            print("==== PAGE BEGIN\n\(web.debugDescription)==== PAGE END")
            return XCTFail("The form shows its field")
        }
        let credential = web.secureTextFields["Authorization"].firstMatch
        waitFor(credential, timeout: 5)
        press(credential)
        type(credential, "uitest-credential")
        press(kind)
        type(kind, "okapi")

        // Return in a field sends. The answer's card has the request's URL,
        // which is nowhere else on the page.
        type(kind, "\n")
        waitForTextInWebView("kind=okapi", timeout: 30)
        waitForTextInWebView("signed: true", timeout: 5)

        // The field still has the focus: what is typed now adds to it.
        type(kind, "-two")
        let send = web.buttons["Send"].firstMatch
        waitForEnabled(send, timeout: 10)
        press(send)
        waitForTextInWebView("kind=okapi-two", timeout: 30)
    }
}

#if os(macOS)
@MainActor
final class MacApiFormUITests: MacMachineUITestCase {
    func testTheFormSendsAndShowsTheAnswer() throws {
        try putInApp("form.ipynb", cells: [codeCell(apiFormSource)])
        try openOnThisMac("form.ipynb")
        let run = element("run-button")
        waitForEnabled(run, timeout: 20)
        run.click()
        checkApiForm(press: { $0.click() }, type: { _, text in app.typeText(text) })
    }
}
#else
@MainActor
final class IOSApiFormUITests: GanymedeUITestCase {
    func testTheFormSendsAndShowsTheAnswer() throws {
        try writeNotebook(relativePath: "form.ipynb", cells: [codeCell(apiFormSource)])
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        launchApp(openPath: "form.ipynb")
        waitForNotebookOpen(timeout: 60)
        // As on the Mac: Run is dimmed until the kernel is ready, and a tap
        // on it then runs nothing, so the form never comes.
        let run = element("run-button")
        waitForEnabled(run, timeout: 60)
        run.tap()
        checkApiForm(press: { $0.tap() }, type: { field, text in field.typeText(text) })
    }
}
#endif

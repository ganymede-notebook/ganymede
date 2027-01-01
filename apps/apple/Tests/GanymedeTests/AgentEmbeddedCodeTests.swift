import SwiftUI
import XCTest

/// HTML, CSS and SQL inside code in the agent's replies (#1536), which the
/// web highlights the same text of (`embedded-languages.test.ts`).
final class AgentEmbeddedCodeTests: XCTestCase {
    private let palette = NotebookSyntaxPalette.light(editorNumber: SidebarRGB(red: 1.0 / 255, green: 2.0 / 255, blue: 3.0 / 255))

    func testTaggedTemplatesColorTheirText() {
        for code in [
            "const a = html`<p>x</p>`", "jupyter.html`<p>x</p>`", "x.y.html`<p>x</p>`",
            "html<Row>`<p>x</p>`", "html /* c */ `<p>x</p>`",
        ] {
            XCTAssertEqual(color("p", after: "`", code), palette.tag.color, code)
            // The embedded plain text has no color, not the string's.
            XCTAssertNil(color("x</", code), code)
        }
        XCTAssertEqual(color("margin", "const s = css`p { margin: 0 }`"), palette.property.color)
        XCTAssertEqual(color("select", "jupyter.sql<{ n: number }>`select 1`"), palette.keyword.color)
        XCTAssertEqual(color("p", "const e = <div>{html`<p>x</p>`}</div>", .tsx), palette.tag.color)
    }

    func testOtherTemplatesStayStrings() {
        for code in [
            "md`<p>x</p>`", "innerHtml`<p>x</p>`", "HTML`<p>x</p>`", "const s = `<p>x</p>`",
            "html(`<p>x</p>`)", "constructor`<p>x</p>`", "const b = a > `<p>html</p>`",
        ] {
            XCTAssertEqual(color("p", code), palette.string.color, code)
        }
    }

    func testHolesStayCode() {
        let code = "html`<p class=\"a ${cls}\">${await f(1)}</p>`; const z = 1;"
        XCTAssertEqual(color("await", code), palette.keyword.color)
        XCTAssertEqual(color("cls", code), palette.variable.color)
        XCTAssertEqual(color("1)", code), palette.number.color)
        XCTAssertEqual(color("class", code), palette.attribute.color)
        XCTAssertEqual(color("\"a ", code), palette.string.color)
        XCTAssertEqual(color("const", code), palette.keyword.color)
        // A hole's plain parts don't take the template's color.
        XCTAssertNil(color("(1", code))
    }

    func testAMixinAloneOnItsLineHasNoStandIn() {
        // With a stand-in, `color` would join the hole's `x` and stop being a
        // property.
        let code = "css`\n  p {\n  ${mixin}\n  color: red }\n`"
        XCTAssertEqual(color("color", code), palette.property.color)
        XCTAssertEqual(color("red", code), palette.atom.color)
    }

    func testNestedTemplates() {
        let code = "html`<ul>${rows.map(r => html`<li>${sql`select 1`}</li>`)}</ul>`"
        XCTAssertEqual(color("ul", code), palette.tag.color)
        XCTAssertEqual(color("li", code), palette.tag.color)
        XCTAssertEqual(color("select", code), palette.keyword.color)
        XCTAssertEqual(color("map", code), palette.property.color)
    }

    func testEscapesAreReadAsTheirCharacter() {
        // `\"` is a quote to the HTML, so the attribute ends where it should.
        let code = "html`<a title=\\\"x\\\">t</a>`; const after = 1;"
        XCTAssertEqual(color("title", code), palette.attribute.color)
        XCTAssertEqual(color("x\\", code), palette.string.color)
        XCTAssertNil(color("t<", code))
        XCTAssertEqual(color("const", code), palette.keyword.color)
        let python = "HTML(\"<a b=\\\"c\\\">t</a>\")"
        XCTAssertEqual(color("b=", python, .python), palette.attribute.color)
        XCTAssertNil(color("t<", python, .python))
        // Doubled braces of an f-string are one brace to the CSS.
        let braces = "css(f\"p {{ margin: {m} }}\")"
        XCTAssertEqual(color("margin", braces, .python), palette.property.color)
    }

    func testPythonStrings() {
        for code in [
            "HTML(\"<p>x</p>\")", "html('<p>x</p>')", "display.HTML(\"<p>x</p>\", metadata=m)",
            "HTML(  # c\n    \"<p>x</p>\"\n)", "HTML(rb\"\"\"<p>x</p>\"\"\")", "HTML(f'<p>{x}</p>')",
        ] {
            XCTAssertEqual(color("p", after: "<", code, .python), palette.tag.color, code)
        }
        XCTAssertEqual(color("margin", "css(\"p { margin: 0 }\")", .python), palette.property.color)
        let adjacent = "HTML(\"<ul>\" f\"<li>{len(x)}</li>\"\n     \"</ul>\")"
        XCTAssertEqual(color("li", adjacent, .python), palette.tag.color)
        XCTAssertEqual(color("ul>\")", adjacent, .python), palette.tag.color)
        XCTAssertEqual(color("len", adjacent, .python), palette.builtin.color)
    }

    func testOtherPythonStringsStayStrings() {
        for code in [
            "response.css(\"p > a\")", "display.css(\"p { a: b }\")", "HTML(data=\"<p>x</p>\")",
            "HTML(\"<p>\" + x)", "x = \"<p>html</p>\"", "to_html(\"<p>x</p>\")", "HTML(x, \"<p>x</p>\")",
            "HTML(t\"<p>{x}</p>\")",
        ] {
            XCTAssertEqual(color("p", after: "\"", code, .python), palette.string.color, code)
        }
    }

    func testCellMagics() {
        let cell = "%%html\n<div id=\"a\">HTML(\"<b>\")</div>\n<style>p { color: red }</style>\n<script>const n = 1;</script>"
        XCTAssertEqual(color("div", cell, .python), palette.tag.color)
        XCTAssertEqual(color("color", cell, .python), palette.property.color)
        XCTAssertEqual(color("const", cell, .python), palette.keyword.color)
        // No Python rule inside the body.
        XCTAssertNil(color("HTML", cell, .python))
        XCTAssertEqual(color("select", "%%sql\nselect a from t", .python), palette.keyword.color)
        XCTAssertEqual(color("const", "\n\n%%javascript\nconst a = 1;", .python), palette.keyword.color)
        XCTAssertEqual(color("margin", "%%css\np { margin: 0 }", .python), palette.property.color)
        XCTAssertNotEqual(color("select", "x = 1\n%%sql\nselect 1", .python), palette.keyword.color)
    }

    func testStylesAndScriptsInsideHTML() {
        let code = "html`<div style=\"color: red\" onclick=\"if (a) go(2)\">x</div><style>p { margin: 0 }</style><script>let y = 1</script>`"
        XCTAssertEqual(color("color", code), palette.property.color)
        XCTAssertEqual(color("if", code), palette.keyword.color)
        XCTAssertEqual(color("2", code), palette.number.color)
        XCTAssertEqual(color("margin", code), palette.property.color)
        XCTAssertEqual(color("let", code), palette.keyword.color)
        let json = "html`<script type=\"application/json\">{\"k\": true}</script>`"
        XCTAssertEqual(color("\"k\"", json), palette.string.color)
        XCTAssertEqual(color("true", json), palette.keyword.color)
        let typed = "html`<script type=\"text/plain\">let z</script>`"
        XCTAssertNil(color("let", typed))
    }

    func testHTMLTokens() {
        let code = "html`<!doctype html><!-- c --><a id=b>&amp;</a>`"
        XCTAssertEqual(color("<!doctype", code), palette.meta.color)
        XCTAssertEqual(color("<!-- c -->", code), palette.comment.color)
        XCTAssertEqual(color("=", code), palette.operatorColor.color)
        XCTAssertEqual(color("&amp;", code), palette.string.color)
        XCTAssertEqual(color("<a", code), palette.bracket.color)
    }

    func testSQLQueryArgumentAndTokens() {
        let code = """
        jupyter.sql.query(`SELECT count(*) AS n, "the col", $$it's$$, E'a\\'b' -- note
        /* a /* nested */ b */ FROM t WHERE x >= 1.5e3 AND y IS NOT NULL AND ${z}`);
        """
        XCTAssertEqual(color("SELECT", code), palette.keyword.color)
        XCTAssertEqual(color("\"the col\"", code), palette.string2.color)
        XCTAssertEqual(color("$$it's$$", code), palette.string.color)
        XCTAssertEqual(color("-- note", code), palette.comment.color)
        XCTAssertEqual(color("b */", code), palette.comment.color)
        XCTAssertEqual(color(">=", code), palette.operatorColor.color)
        XCTAssertEqual(color("1.5e3", code), palette.number.color)
        XCTAssertEqual(color("NOT", code), palette.keyword.color)
        XCTAssertEqual(color("NULL", code), palette.keyword.color)
        XCTAssertNil(color("t WHERE", code))
        XCTAssertEqual(color("z", code), palette.variable.color)
        XCTAssertEqual(color("select", "x.sql.query?.(/* c */ `select 1`)"), palette.keyword.color)
        XCTAssertEqual(color("select", "x.db.query(`select 1`)"), palette.string.color)
    }

    func testTextStillBeingWrittenIsHighlightedToTheEnd() {
        XCTAssertEqual(color("div", "html`<div>a"), palette.tag.color)
        XCTAssertEqual(color("div", "const x = 1\nconst page = html`<ul>${rows}<div class=\""), palette.tag.color)
        XCTAssertEqual(color("margin", "html`<style>p { margin: 0"), palette.property.color)
        XCTAssertEqual(color("let", "html`<script>let x"), palette.keyword.color)
        XCTAssertEqual(color("abc", "html`<!-- abc"), palette.comment.color)
        XCTAssertEqual(color("select", "sql`select a from"), palette.keyword.color)
        XCTAssertEqual(color("div", "HTML(\"<div>a", .python), palette.tag.color)
        XCTAssertEqual(color("div", "HTML(\"\"\"\n<div>\na", .python), palette.tag.color)
        XCTAssertEqual(color("div", "HTML(f\"<div>{x", .python), palette.tag.color)
        XCTAssertEqual(color("div", "x = 1\ndisplay(HTML(\"\"\"<div>", .python), palette.tag.color)
        for (code, language) in [
            ("html`", TextLanguage.typescript), ("html`${", .typescript), ("HTML(\"a\\", .python), ("%%html", .python),
        ] {
            _ = AgentCodeHighlighter.spans(code, language: language)
        }
    }

    func testEmojiKeepTheOffsets() {
        let code = "// 🌙\nhtml`🌙 <b>héllo 🌙</b>${x}<i>y</i>`"
        XCTAssertEqual(color("b", code), palette.tag.color)
        XCTAssertNil(color("héllo", code))
        XCTAssertEqual(color("i", after: "}<", code), palette.tag.color)
    }

    func testAStringWithTooManyHolesStaysAString() {
        // `n - 1` holes make `n` ranges.
        // A piece for each hole and one for the text after the last.
        let under = "html`<p>" + String(repeating: "a${x}", count: AgentEmbeddedCode.maxRanges - 1) + "z`"
        XCTAssertEqual(color("p", after: "<", under), palette.tag.color)
        let over = "html`<p>" + String(repeating: "a${x}", count: AgentEmbeddedCode.maxRanges) + "z`"
        XCTAssertLessThanOrEqual(over.utf16.count, AgentCodeHighlighter.maxLength)
        XCTAssertEqual(color("p", after: "<", over), palette.string.color)
    }

    func testUsingInEmbeddedTextIsNotADeclaration() {
        let code = "const a = html`<p>\nusing x = 1\n</p>`"
        XCTAssertNil(color("using", code))
    }

    // MARK: - Helpers

    /// The color of the first `needle` after the first `after` in `code`.
    private func color(
        _ needle: String, after: String = "", _ code: String, _ language: TextLanguage = .typescript,
        file: StaticString = #filePath, line: UInt = #line
    ) -> Color? {
        guard let attributed = AgentCodeHighlighter.highlight(code, language: language, palette: palette) else {
            XCTFail("not highlighted: \(code)", file: file, line: line)
            return nil
        }
        let text = String(attributed.characters)
        let from = after.isEmpty ? text.startIndex : text.range(of: after)?.upperBound ?? text.endIndex
        guard let range = text.range(of: needle, range: from..<text.endIndex) else {
            XCTFail("no \(needle) in \(code)", file: file, line: line)
            return nil
        }
        let start = attributed.characters.index(
            attributed.startIndex, offsetBy: text.distance(from: text.startIndex, to: range.lowerBound))
        return attributed[start..<attributed.characters.index(after: start)].runs.first?.foregroundColor
    }
}

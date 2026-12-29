## 2026-12-28, Agent panel button tests on iPad (#1472)

The agent panel's edit card stacks Accept and Reject on iPad and iPhone when
they don't fit side by side, and New keeps the subheadline size there. No test
covered either, because `AgentInspectorSizeTests` is macOS only. UIKit doesn't
show SwiftUI buttons as views a test can find, so the two pieces are now views
of their own, `AgentEditButtons` and `AgentNewButton`, which look the same as
before. `AgentInspectorTouchSizeTests` measures them alone on iOS, and checks
that the edit card in the whole panel is as tall as one with stacked buttons.

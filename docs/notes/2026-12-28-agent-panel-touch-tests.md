## 2026-12-28, Agent panel button tests on iPad (#1472)

The agent panel's edit card stacks Accept and Reject on iPad and iPhone when
they don't fit side by side, and New keeps the subheadline size there. No test
covered either, because `AgentInspectorSizeTests` is macOS only. The two
pieces are now views of their own, `AgentEditButtons` and `AgentNewButton`,
with no change in how they look, since UIKit doesn't show SwiftUI buttons as
views a test can find. `AgentInspectorTouchSizeTests` hosts them on iOS and
compares their sizes.

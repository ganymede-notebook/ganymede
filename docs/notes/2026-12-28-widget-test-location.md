## 2026-12-28, The widget refresh test that hung (#1431)

`testResolveTimelineMatchesDarwinPrivateVarCopyAndRunsUnderSelectedNotebookPath`
failed on the iOS job at a 10, a 30 and then a 120 second limit, while the
script runs beside it took under a second. It is the only widget test with
a kept grant for `location`, and a run reads the system's status only for a
kept grant: for location, `CLLocationManager.authorizationStatus` on the
main thread, which can wait for the simulator's location service. That is
from reading the code; the hang wasn't reproduced.

`WidgetRefresher.resolveTimeline` and `makeBridge` take a location provider
now, and the test passes one that is granted. It also checks that the run
read it, so the grant is found under the path the widget was picked with.
The tests' limit is back at 30 seconds: a longer one only hid this. The app
is unchanged: nothing shows it waiting there.

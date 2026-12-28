## 2026-12-28, Every reference Insert the app receives gets an answer (#1487)

A tap on "Insert into notebook" on the iPhone once did nothing: no cell and
no "Couldn't insert". The cause of that run isn't proven. The app could be
silent in three ways:

- the notebook to insert into went away after Insert was enabled,
- the app had Insert off while the page's button was still on,
- the notebook's page, suspended or stuck, never answered the command.

The first two now tell the reference the insert was refused. For the third,
`commandWhenNotebookOpens` gives the page 15 seconds from when the command is
sent (the page itself waits up to 10 for the room), plus 2 seconds of grace.
The page gets the deadline as `window.ganymede.command`'s third argument, and
`insert-snippet` inserts nothing past it, so no cell appears after "Couldn't
insert". The 30 second wait for a notebook to open no longer ends a command
that was already sent.

The log (subsystem `com.ganymede-server.Ganymede`) has, in category
`reference`, the click's request number and one of: received, then Insert is
off, no notebook takes it, or handed over followed by taken or couldn't
insert. A message the app can't read logs "reference example message
rejected". Neither a received nor a rejected line after a tap means no message
from the reference's main page reached the app.

A hand-over waits for a notebook before anything is sent, so category `page`
says how far it got, naming only the command: waiting for a notebook to open;
sent to the page; not sent, the page isn't ready; no notebook opened in time;
dropped, the notebook takes no edits or the page was forgotten; page gave no
answer in time; page answered true or false (false also when the call to the
page fails), with "after the limit" when it came too late to count. Other
commands, such as rename, log none of these.

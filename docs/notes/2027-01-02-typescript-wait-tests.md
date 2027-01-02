## 2027-01-02, Tests for the wait for TypeScript (#1693)

While TypeScript loads, deleting the cell or closing its notebook stops the
kernel being asked, and a wait nobody wants any more ends in no. A Tab made
before the notebook stopped being editable also brings no late list, and each
of these checks now has a test.

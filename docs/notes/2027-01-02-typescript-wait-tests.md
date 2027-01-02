## 2027-01-02, Tests for the wait for TypeScript (#1693)

While TypeScript loads, deleting the cell or closing its notebook stops the
kernel being asked, and a wait nobody wants any more ends in no. Once the
notebook can't be edited, pressing Tab again ends the wait of the Tab before
it. Each of these checks now has a test.

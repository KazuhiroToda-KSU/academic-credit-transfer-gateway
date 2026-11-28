# Sample Scenarios RUNBOOK

The home institution (home) input uses the **Sample student information system (Sample SIS)** format
(a fictional format, defined in [spec/sample-sis-format.md](../../../../spec/sample-sis-format.md)),
and the host institution (host) input is a Moodle grade export. Students, names and raw scores
are all mechanically generated dummy data and can be regenerated with `pnpm generate-pilot-2026`.
For how to run the scenarios, see "Sample scenarios" in the [README](../../../../README.md#sample-scenarios).

| Scenario | Course (course_key) | Content |
|---|---|---|
| [scenario-a-backfill](scenario-a-backfill/) | CX-101 to CX-103 | Introduction partway through the term: enrollment of 60 students → Moodle grades in 3 files, one per course |
| [scenario-b-batches](scenario-b-batches/) | CX-104 | Split rosters of 10+5 students, 3 not yet graded → re-import sends only the rest |
| [scenario-c-cancel](scenario-c-cancel/) | CX-105 | Cancellation of 2 students → automatically excluded as cancelled when grades are sent |
| [scenario-d-errors](scenario-d-errors/) | CX-999 / CX-106 and others | Not in the course map / not offered (400) / out-of-range raw score / raw score boundaries (0, 100, 87.5) |

- The correlation key is (common student ID × course × term): **it does not depend on execution order**
- The Moodle grades include the host institution's own students (`local001@univ-b.example`);
  this also checks that they are automatically skipped as not on the roster (nothing is sent by mistake)
- Submitting the same roster again skips the rows already sent, as already sent

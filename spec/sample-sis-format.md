# CSV Formats of the Sample Student Information System (Sample SIS)

Among the institution-format adapters in this repository, the ones on the home institution side handle the CSV files of a fictional student information system, "Sample SIS". Sample SIS is a format defined within this repository to show what work the adapter layer does. It is not the format of an actual product or of an actual university's student information system.

In the pilot reported in the paper, the adapters used matched the format that the home institution's student information system actually outputs. That format is specific to the university, so it is not published; it has been replaced here by the Sample SIS adapters, which have the same role. What was replaced is the adapters (`src/csv/adapters/sample-sis-*.ts`) and their tests, the example CSV files and the configuration values. The replacement does not touch the common messages, signing and verification, the workflow or the partnership configuration mechanism.

The adapters on the host institution side handle Moodle formats (importing grade exports and writing bulk user upload CSV files). Moodle is a publicly available product, and its formats are outside the scope of this document.

## Common conventions

- The first line is a header line, and columns are identified by their names. Column order does not matter.
- A file that lacks a required column is rejected with an error at import time. Columns other than the required ones may be missing, and extra columns may be present; the file is still imported.
- The input character encoding is detected automatically (UTF-8, UTF-8 with BOM, Shift_JIS). The Sample SIS examples are stored as UTF-8.
- The output character encoding is set by the Gateway setting `csv_output_encoding`. The example configuration sets it to `utf8`. Output line endings are CRLF.

## 1. Roster (input: sending enrollments)

Adapter: `src/csv/adapters/sample-sis-enrollment.ts`
Command: `pnpm pilot-csv enroll <csv> <config>`, or the `サンプル教務システム形式` (Sample SIS format) card in the UI

| Column | Required | Handling |
|---|---|---|
| `student_no` | Required | Student number. The conversion rule (`shared_id_local_rule`) and the scope (`shared_id_domain`) are applied to create the common student ID (`student_shared_id`). The original notation is recorded in the sender's audit log |
| `course_key` | Required | Key that identifies the course on the home institution side. It is looked up in the course map (`course_map_path`) to get the host institution's course (`target_course_id`), the destination (`aud`) and the term (`target_term`). Rows whose key is not in the course map are not sent |
| `student_name` | Optional | Sent as `student_display_name` only when the setting `send_student_name` is enabled. Not read when it is disabled |
| `academic_year` | Optional | Not read (the term comes from the course map) |
| `enrollment_status` | Optional | Not read |
| `note` | Optional | Not read |

Example:

```csv
student_no,student_name,course_key,academic_year,enrollment_status,note
24K0001,鈴木 太郎,CX-101,2026,enrolled,
24K0002,高橋 太郎,CX-101,2026,enrolled,
```

When the same roster is submitted again, rows that have already been sent and have not been cancelled (same student, course, term and destination) are not sent. A cancelled enrollment can be sent again.

## 2. Cancellation list (input: sending enrollment cancellations)

Adapter: `src/csv/adapters/sample-sis-cancellation.ts`
Command: `pnpm pilot-csv cancel <csv> <config>`, or the same card in the UI

| Column | Required | Handling |
|---|---|---|
| `student_no` | Required | Converted to the common student ID with the same rule as the roster |
| `course_key` | Required | Looked up in the course map to get the course, the term and the destination |
| `reason` | Optional | Sent as the reason for the cancellation (`reason`). If empty, a default text is used |

Example:

```csv
student_no,course_key,reason
24K0205,CX-105,履修取消(本人申請)
```

Each row is matched to a sent enrollment by (common student ID, course, term), and `enrollment_cancellation` is sent with the same `request_id`. Rows with no matching enrollment, rows that have already been cancelled and rows whose grade has been finalized are not sent.

## 3. Grade import (output: writing out received grades)

Adapter: `src/csv/adapters/sample-sis-grades-out.ts`
Command: `pnpm pilot-csv export-sis-grades <out.csv> <config>`, or the export section of the UI

| Column | Content |
|---|---|
| `student_no` | The student number in its original notation, recorded when the enrollment was sent |
| `course_key` | The key found by looking up the course map in reverse from the received course (`target_course_id`) |
| `academic_year` | The received term (`target_term`) |
| `term_code` | `term_code` in the course map |
| `score` | The received raw score (`score`). Conversion to letter grades is done on the student information system side, not by the Gateway |
| `course_code` | Reference column. `course_code` in the course map |
| `course_title` | Reference column. `course_title` in the course map |
| `student_name` | Reference column. The `student_display_name` of the enrollment that the home institution itself sent |

The reference columns are filled only when the setting `grade_csv_reference_columns` is enabled. By default they are empty. Grade messages do not carry names, so `student_name` is not a value received from the counterpart but a value written back from the institution's own sending record.

Example (default settings):

```csv
student_no,course_key,academic_year,term_code,score,course_code,course_title,student_name
24K0001,CX-101,2026,S1,67,,,
```

## Example values for the partnership configuration

The values used in the example configuration (`examples/configs/`, `examples/course-maps/`) and in the tests were all created for this document.

| Item | Example value |
|---|---|
| Student number | The form `24K0001` (2 digits, 1 letter, 4 digits) |
| Conversion rule to the common student ID | `shared_id_local_rule: { "prefix": "u", "lowercase": true }`, `shared_id_domain: "univ-a.example"`. `24K0001` becomes `u24k0001@univ-a.example`. The conversion is idempotent: applying it again to an already converted value does not change it |
| Domain normalization | `domain_normalization: { "mail.univ-a.example": "univ-a.example" }`. Aligns the domain of email addresses registered in the host institution's LMS with the scope of the common student ID |
| Course keys and codes | `CX-101` to `CX-107`, `XC-0101` to `XC-0107` |
| Term codes | `S1`, `S2` |
| Course names | `データ活用入門`, `地域連携演習`, etc. All of them are fictional courses |

One entry of the course map (`course-map.sample.json`) has the following form.

```json
{
  "course_key": "CX-101",
  "course1": "データ活用入門",
  "provider_iss": "https://univ-b.example",
  "term": "2026",
  "course_code": "XC-0101",
  "course_title": "データ活用入門(単位互換)",
  "term_code": "S1"
}
```

`course1` is the identifier of the course in the host institution's LMS and is sent as is as the message's `target_course_id`. The host institution side keeps a list of the courses and terms it accepts (`offered-courses.sample.json`), and enrollments for courses not in the list are rejected on receipt.

## Adapting to another student information system

The adapters are responsible for three things: (1) extracting the student number and the course key from a CSV row, (2) looking up the partnership configuration and building the message, and (3) writing received messages back as rows that the student information system can import. To adapt to another student information system, replace these three adapters with ones that read and write its format. The steps after building the message (signing, sending, the receiver's checks, the workflow state) do not depend on the adapters.

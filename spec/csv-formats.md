# CSV Formats — Records System ↔ Gateway

This document defines the columns of the generic CSV files exchanged between each institution's student information system or LMS and that institution's Gateway. The column definitions and the conversion to messages are in `src/csv/*.ts`; this document describes them.

What flows between institutions is signed messages (JWS), not CSV. CSV is the format for input to the Gateway and output from the Gateway within each institution. See [`messages.md`](messages.md) for the message definitions.

The home institution (where the student is enrolled) is written as home, and the host institution (which offers the course) as host. In the examples, home is University A (`https://univ-a.example`) and host is University B (`https://univ-b.example`). "The paper" refers to K. Toda, M. Hori, T. Akiyama, "A VC-Aligned Backend Protocol for Inter-Institutional Credit Transfer", COMPSAC 2026 (SDIM Workshop).

## Five CSV kinds

```
Phase 1 (inquiry)
home SIS ──[(1) inquiry-request]──> Gateway A ─JWS─> Gateway B ──[(1) inquiry-request]──> host SIS
home SIS <──[(2) inquiry-response]── Gateway A <─JWS─ Gateway B <──[(2) inquiry-response]── host SIS

Phase 1 (enrollment)
home SIS ──[(3) enrollment]────────> Gateway A ─JWS─> Gateway B ──[(3) enrollment]────────> host LMS staff

Phase 3 (grades)
home SIS <──[(4) grade]───────────── Gateway A <─JWS─ Gateway B <──[(4) grade]───────────── host LMS staff

Cancellation (either home or host can send it)
sender ──[(5) enrollment-cancellation]──> Gateway ─JWS─> Gateway ──[(5) enrollment-cancellation]──> receiver
```

| # | Kind (CLI argument) | Columns | Message |
|---|---|---|---|
| 1 | `inquiry-request` | 5 | `inquiry_request` |
| 2 | `inquiry-response` | 4 | `inquiry_response` |
| 3 | `enrollment` | 8 | `enrollment_confirmation` |
| 4 | `grade` | 13 | `grade_report` |
| 5 | `enrollment-cancellation` | 5 | `enrollment_cancellation` |

Each kind uses the same columns for the sender's input and the receiver's output. Input is rows created by the sending institution. Output is rows that the receiving Gateway assembles from the verified message and its own audit log. Some columns have different meanings in input and output (`相手機関` and `学生ID`).

Input and output are done as follows.

| Operation | CLI | Browser UI |
|---|---|---|
| Input (send) | `pnpm csv-import <kind> <csv> <gateway-config.json> [--to <iss>]` | CSV import page |
| Output (received messages) | `pnpm csv-export <kind> <output-csv> <gateway-config.json>` | Select received messages and download |

## Common column: `相手機関`

`相手機関` (partner institution) is the first column of every kind. It holds the `iss` of the partner institution (for example `https://univ-b.example`). Empty values are not accepted.

| Direction | Meaning of `相手機関` | Source of the value |
|---|---|---|
| Input (send) | `iss` of the destination institution | Entered by staff |
| Output (receive) | `iss` of the sending institution | The sender whose signature was verified on receipt (the `iss` of the audit log entry) |

In input, the destination is determined row by row. One CSV may contain rows for several destinations. The Gateway does not send rows whose value equals its own `iss`, or rows for institutions that are not in the trust list.

The value resolved as the destination becomes the message's `aud`. The receiving Gateway rejects a message whose `aud` does not match its own `iss` (Receiver checks in [`messages.md`](messages.md)). Who the counterpart is is confirmed not by this column but by verifying the JWS signature with the key in the trust list (the paper, §III-C).

If `--to <iss>` is given on the CLI, the specified destination is used for every row of that import in place of the column value.

## Common column: `学生ID`

`学生ID` (student ID) is an identifier internal to each institution. It is not included in messages. It is stored in the Gateway's audit log (`local_context`). Within the same workflow, the value differs between the home-side CSV and the host-side CSV.

| Side | Value |
|---|---|
| Input of the side that started the workflow | The institution's own identifier entered by staff (student number, etc.) |
| Receiver's output (workflow that starts with an inquiry) | A temporary student ID (for example `T-001`) assigned by the receiving Gateway when it receives the `inquiry_request`. The prefix can be changed with the setting `temp_student_id_prefix` |
| Receiver's output (workflow that starts with an enrollment) | The part of `student_shared_id` before `@` (for example `u24k0001`) |
| Output of the side that received the reply | The `学生ID` that the institution entered when it sent in the same workflow |

The receiving Gateway carries the same `学生ID` over to later messages with the same `request_id`. The `request_id` (a UUID) is not written to CSV. Staff who create a later CSV (inquiry response, grade, cancellation) enter `相手機関` and `学生ID` (and, for some kinds, the course and term), and the Gateway searches the audit log with them to determine the `request_id`.

---

## 1. Inquiry Request CSV

5 columns. Used for Step 3 in Fig. 2 of the paper (`inquiry_request`).

This message carries no information that identifies the student. The value of the `学生ID` column is not sent.

| Column | Required | Meaning | Message field |
|---|---|---|---|
| `相手機関` | Required | In input, the `iss` of the destination host. In output, the `iss` of the sending home | `aud` (on input) |
| `学生ID` | Required | In input, the home identifier. In output, the temporary student ID assigned by the host Gateway | Not sent (stored in `local_context` of the audit log) |
| `コースID` | Required | The host course ID | `target_course_id` |
| `年度` | Required | The target year or term, as written | `target_term` |
| `修得済み前提単位` | Optional | IDs of courses the student has completed at home, separated by `;`. The IDs use the home notation. Example: `MATH-101;MATH-102` | `prerequisites_completed` (array of course IDs) |

The separator in `修得済み前提単位` may be either the ASCII `;` or the full-width `；`. Whitespace around each ID is removed. In output, the IDs are joined with `;`. An empty value becomes an empty array, which means there are no completed courses to report.

Home reports facts using its own course IDs. Whether those courses satisfy the host's prerequisites is decided by host and answered in `inquiry_response`. Grades and the terms in which courses were completed are not sent at the inquiry stage.

### Example (home input)

```csv
相手機関,学生ID,コースID,年度,修得済み前提単位
https://univ-b.example,24K0001,データ活用入門,2026,MATH-101;MATH-102
https://univ-b.example,24K0002,データ活用入門,2026,MATH-101
https://univ-b.example,24K0003,地域連携演習,2026,
```

### Behavior of the sender (home Gateway)

- Generates a new `request_id` for each row.
- Does not send a row if an inquiry with the same `学生ID`, `コースID`, `年度` and destination has already been sent.

### Behavior of the receiver (host Gateway)

- Assigns a temporary student ID to each received `inquiry_request` and puts it in the `学生ID` column of the output.

---

## 2. Inquiry Response CSV

4 columns. Used for Step 4 in Fig. 2 of the paper (`inquiry_response`).

| Column | Required | Meaning | Message field |
|---|---|---|---|
| `相手機関` | Required | In input, the `iss` of the destination home. In output, the `iss` of the sending host | `aud` (on input) |
| `学生ID` | Required | In input, the temporary student ID assigned by the host Gateway. In output, the `学生ID` that home entered in the inquiry input | Not sent (used to look up the `request_id`) |
| `ステータス` | Required | Whether the student can be accepted | `status` |
| `理由` | Optional | Free text | `reason` (not sent if empty) |

The values that can be written in `ステータス` are listed below. Letters are case-insensitive. Output is `acceptable` or `not_acceptable`.

| `status` | Values accepted in input |
|---|---|
| `acceptable` | `acceptable`, `受入可`, `受入れ可`, `ok`, `yes`, `可`, `○` |
| `not_acceptable` | `not_acceptable`, `受入不可`, `受入れ不可`, `ng`, `no`, `不可`, `×` |

### Example (host input)

```csv
相手機関,学生ID,ステータス,理由
https://univ-a.example,T-001,acceptable,
https://univ-a.example,T-002,acceptable,
https://univ-a.example,T-003,not_acceptable,定員超過
```

### Example (home output)

```csv
相手機関,学生ID,ステータス,理由
https://univ-b.example,24K0001,acceptable,
https://univ-b.example,24K0002,acceptable,
https://univ-b.example,24K0003,not_acceptable,定員超過
```

### Behavior of the sender (host Gateway)

- Searches the audit log for an `inquiry_request` received from `相手機関` whose `学生ID` matches, and sends the response with its `request_id`. Temporary student IDs are numbered in one sequence across the host, so the search also uses the sending institution as a condition.
- Does not send a row that has no matching inquiry, or a row whose response has already been sent.

### Behavior of the receiver (home Gateway)

- Carries over the `学生ID` of the `inquiry_request` that the institution sent with the same `request_id`, and puts it in the `学生ID` column of the output.

---

## 3. Enrollment CSV

8 columns. Used for Step 5 in Fig. 2 of the paper (`enrollment_confirmation`).

| Column | Required | Meaning | Message field |
|---|---|---|---|
| `相手機関` | Required | In input, the `iss` of the destination host. In output, the `iss` of the sending home | `aud` (on input) |
| `学生ID` | Required | In input, the home identifier. In output, the host-side `学生ID` (see "Common column: `学生ID`") | Not sent (stored in `local_context` of the audit log; also used to look up the preceding inquiry) |
| `姓` | Required | Family name | Sent as `student_display_name`, with `姓` and `名` joined by a space, only when the setting `send_student_name` is `true`. The default is `false`, in which case they are neither sent nor stored |
| `名` | Required | Given name | Same as above |
| `メールアドレス` | Optional | Contact email address | `student_email` (not sent if empty) |
| `学認subjectId` | Required | The common student identifier defined in the agreement. Example: `u24k0001@univ-a.example` | `student_shared_id` |
| `コースID` | Required | The host course ID | `target_course_id` |
| `年度` | Required | The target year or term, as written | `target_term` |

The column name `学認subjectId` (GakuNin subjectId) follows the implementation. Which attribute is used for the value (ePPN, pairwise-id, etc.) and how much pseudonymity it has are defined in the agreement.

### Example (home input)

```csv
相手機関,学生ID,姓,名,メールアドレス,学認subjectId,コースID,年度
https://univ-b.example,24K0001,山田,太郎,,u24k0001@univ-a.example,データ活用入門,2026
```

### Behavior of the sender (home Gateway)

For each row, the Gateway searches the audit log for an `inquiry_request` sent with the same `学生ID`, `コースID`, `年度` and destination (`findPriorInquiry`).

| State of the preceding inquiry | Behavior |
|---|---|
| An `acceptable` response has been received | Sends, carrying over the `request_id` of the inquiry |
| A `not_acceptable` response has been received | Does not send |
| No response has been received | Does not send. If the enrollment arrived first, the receiver's workflow would advance to `ENROLLED`, and the inquiry response arriving later would be rejected with `invalid_state_transition`. Importing the same CSV again after the response has been received sends the row |
| No inquiry has been sent | Generates a new `request_id` and sends. The receiver also accepts enrollments that did not go through an inquiry |

Duplicates are then checked. A row that carries over the `request_id` of an inquiry is not sent if an enrollment with that `request_id` has already been sent. A row sent with a new `request_id` is not sent if an enrollment with the same `学認subjectId`, `コースID`, `年度` and destination has already been sent and has not been cancelled.

### Behavior of the receiver (host Gateway)

- In the output, the `学認subjectId` column holds `student_shared_id` and the `メールアドレス` column holds `student_email`.
- If `student_display_name` is received, it is split on whitespace (ASCII or full-width). The first word goes into `姓` and the rest into `名`. If it cannot be split, the whole value goes into `姓`. If it is not received, `姓` and `名` are empty.

---

## 4. Grade CSV

13 columns. Used for Step 8 in Fig. 2 of the paper (`grade_report`).

The header must contain all 13 columns. The columns whose values are required are shown in the table below.

| Column | Required | Meaning | Message field |
|---|---|---|---|
| `相手機関` | Required | In input, the `iss` of the destination home. In output, the `iss` of the sending host | `aud` (on input) |
| `学生ID` | Required | In input, the host-side `学生ID` (the value in the enrollment output). In output, the `学生ID` that home entered in the enrollment input | Not sent (used to look up the `request_id`) |
| `姓` | Optional | Family name | Not sent |
| `名` | Optional | Given name | Not sent |
| `バッジ名` | Optional | Open Badges badge name | `badge_name` (not sent if empty) |
| `コースID` | Required | The host course ID | `target_course_id` |
| `コース名` | Optional | Course name | Not sent |
| `年度` | Required | The target year or term, as written | `target_term` |
| `素点` | Required | A number from 0 to 100 inclusive, evaluated by host. Decimals are allowed (for example `87.5`) | `score` |
| `フィードバック` | Optional | Free text from the instructor | `feedback` (not sent if empty) |
| `ハッシュ` | Optional | A hash value defined by the implementation. The Gateway carries it without interpreting it | `hash` (not sent if empty) |
| `単位数` (credits) | Optional | The value is not read | Not sent |
| `合否` (pass/fail) | Optional | The value is not read | Not sent |

If any row has a `素点` that is not a number or is out of range, the import of the whole file is aborted. The error contains the row number and the `学生ID`.

The message carries the raw score. Pass/fail decisions, conversion to letter grades and credit recognition are done by home under the agreement. For this reason `単位数` and `合否` are not sent and are also empty in output. Messages built from the generic grade CSV do not contain `student_shared_id`.

### Example (host input)

```csv
相手機関,学生ID,姓,名,バッジ名,コースID,コース名,年度,素点,フィードバック,ハッシュ,単位数,合否
https://univ-a.example,u24k0001,,,,データ活用入門,,2026,85,,,,
https://univ-a.example,u24k0002,,,,データ活用入門,,2026,72.5,課題の提出が安定していた。,,,
```

### Behavior of the sender (host Gateway)

- Searches the audit log for an `enrollment_confirmation` received from `相手機関` whose `学生ID`, `コースID` and `年度` match (`findPriorEnrollment`), and sends the grade with its `request_id`.
- Does not send a row whose matching enrollment has been cancelled, or a row whose grade has already been sent.
- Does not send a row that has no matching enrollment.

`pnpm csv-import grade` treats a file whose header contains `メールアドレス` and `コース合計` (course total) as a Moodle grade export, and processes it with the Moodle adapter instead of the format in this section (see "Institution-format adapters").

### Behavior of the receiver (home Gateway)

- The `学生ID` column of the output holds the `学生ID` of the `enrollment_confirmation` that the institution sent with the same `request_id`.
- `姓` and `名` in the output hold the values of `姓` and `名` in the audit log's `local_context` when they are present, and are empty otherwise. The current sending path stores only `学生ID` in `local_context`.
- `コース名`, `単位数` and `合否` in the output are empty.

---

## 5. Enrollment Cancellation CSV

5 columns. Corresponds to `enrollment_cancellation`. Both home and host can send a cancellation in the same format. The design of cancellation is in [`state-management.md`](state-management.md) §1.2 and §5.

| Column | Required | Meaning | Message field |
|---|---|---|---|
| `相手機関` | Required | In input, the `iss` of the destination institution. In output, the `iss` of the sending institution | `aud` (on input) |
| `学生ID` | Required | The institution's own `学生ID` (see "Common column: `学生ID`") | Not sent (used to look up the `request_id`) |
| `コースID` | Required | The host course ID | Not sent (used to look up the `request_id`) |
| `年度` | Required | The target year or term, as written | Not sent (used to look up the `request_id`) |
| `理由` | Required | Reason for the cancellation | `reason` |

### Example (home input)

```csv
相手機関,学生ID,コースID,年度,理由
https://univ-b.example,24K0001,データ活用入門,2026,学生本人より履修取消の申し出があったため
```

### Behavior of the sending Gateway

- Searches the audit log for an `enrollment_confirmation` sent to or received from `相手機関` whose `学生ID`, `コースID` and `年度` match (`findPriorEnrollment`).
- Does not send a row that has no matching enrollment, or a row that has already been cancelled.
- Sends the cancellation with the `request_id` of the matched enrollment. It does not generate a new `request_id`.

On this path, the sender does not check whether the grade of the workflow has been finalized. The receiver rejects such a cancellation with `invalid_state_transition`.

### Behavior of the receiving Gateway

- Rejects a cancellation with `no_matching_outgoing` if the audit log has no entry with the same `request_id` that was sent to, or received from, the cancelling institution.
- `コースID` and `年度` in the output are taken from the `enrollment_confirmation` with the same `request_id`. `学生ID` carries over the value of the same workflow.

---

## Headers, character encoding and line endings

- Header: the first line holds the column names. A file is imported only if it has all the columns defined for its kind and no other columns. Column order does not matter. Output follows the order of the tables above.
- Whitespace around values is removed. Blank lines are skipped.
- If any row has an empty required column or a value in the wrong format, the whole file is not imported.
- Character encoding (input): `pnpm csv-import` reads files as UTF-8. The UI import page detects UTF-8 (with or without BOM) and Shift_JIS automatically.
- Character encoding (output): `pnpm csv-export` and the UI download both write UTF-8 without BOM.
- Line endings: input accepts both `\n` and `\r\n`. Output uses `\n`.
- Quoting: a field that contains `,`, `"` or a line break is enclosed in double quotes (RFC 4180).

## Institution-format adapters

Separately from the generic CSV, `src/csv/adapters/` contains adapters that read and write the formats of specific systems as they are. With these, staff do not need to enter `相手機関` or `学認subjectId`. The Gateway determines the destination, course, term and `student_shared_id` from its configuration (course map, domain of the common student identifier, offered-course list) and the audit log.

| Side | Format | Direction | Adapter | CLI |
|---|---|---|---|---|
| home | Roster of the Sample student information system (Sample SIS) | Input → `enrollment_confirmation` | `sample-sis-enrollment.ts` | `pnpm pilot-csv enroll` |
| home | Sample SIS cancellation list | Input → `enrollment_cancellation` | `sample-sis-cancellation.ts` | `pnpm pilot-csv cancel` |
| home | Sample SIS grade-import CSV | `grade_report` → output | `sample-sis-grades-out.ts` | `pnpm pilot-csv export-sis-grades` |
| host | Moodle grade export | Input → `grade_report` | `moodle-grades.ts` | `pnpm pilot-csv grades` |
| host | Moodle user upload CSV | `enrollment_confirmation` → output | `moodle-user-upload.ts` | `pnpm pilot-csv export-moodle-users` |

Sample SIS is a fictional student information system defined for this repository. It is not the format of an actual system. The columns, character encodings and settings that the adapters handle are described in [`sample-sis-format.md`](sample-sis-format.md).

## Handling of personal data

- Values of the `学生ID` column are not included in messages. They are stored in the sending Gateway's audit log. Note that when the receiving Gateway accepts a message, it includes the `学生ID` determined on the receiving side in the HTTP response (the body of the 200).
- The two inquiry messages carry no information that identifies the student.
- The student's name is included in `enrollment_confirmation` only when the sender enables `send_student_name`.
- `student_shared_id` is an identifier passed to the partner institution. Which attribute is used is defined in the agreement.
- The Gateway stores sent messages, their JWS and the `学生ID` in the audit log, and refers to the audit log for later processing (looking up the `request_id` for inquiry responses, grades and cancellations).

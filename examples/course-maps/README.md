# Example Partnership Configuration (Course Map and Offered-Course List)

Examples of the partnership configuration that the institution-format CSV adapters look up. All values are fictional. The formats and the meaning of each item are described in [spec/sample-sis-format.md](../../spec/sample-sis-format.md).

| File | Placed at | Configuration key | Content |
|---|---|---|---|
| [course-map.sample.json](course-map.sample.json) | home institution (home) | `course_map_path` | Maps the home institution's course key (`course_key`) to the host institution's course (`course1`), the destination (`provider_iss`) and the term (`term`). When grades are written back, the lookup is done in reverse |
| [offered-courses.sample.json](offered-courses.sample.json) | host institution (host) | `offered_courses_path` | List of the courses and terms that are accepted. An enrollment for a course not in the list is rejected on receipt with `400 course_not_offered`. Also used as the candidate courses when grades are imported |

`CX-106` (`環境科学概論`) in the course map is intentionally left out of the offered-course list. This is to check that the host institution detects an error in the home institution's course map on receipt (scenario D).

The related Gateway settings are as follows.

| Key | Placed at | Content |
|---|---|---|
| `shared_id_domain` | home | Scope appended to the student number to form the common student ID |
| `shared_id_local_rule` | both | Rule for creating the local part of the common student ID from the student number (adding a prefix and converting to lowercase) |
| `domain_normalization` | both | Mapping that aligns the domain of email addresses in the LMS with the scope of the common student ID |
| `send_student_name` | home | Whether names are included in enrollments (not included by default) |
| `grade_csv_reference_columns` | home | Whether the reference columns of the grade-import CSV are filled (empty by default) |
| `csv_output_encoding` | both | Character encoding of output CSV files (`shift_jis` / `utf8` / `utf8_bom`) |

These settings are read once when the Gateway starts. Restart the Gateway after changing them.

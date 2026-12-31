import { beforeEach, describe, expect, it, vi } from "vitest";

const { select } = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("./db", () => ({
  db: async () => ({ select }),
  execRetry: vi.fn(),
}));

import { attendanceSchoolYear, hasDuplicateAttendanceNames, monthGrid } from "./monthAttendance";

describe("school-year attendance roster", () => {
  beforeEach(() => select.mockReset());

  it.each([
    [2027, 1, 2026],
    [2027, 8, 2026],
    [2027, 9, 2027],
    [2027, 12, 2027],
  ])("maps %i month %i to school year %i", (year, month, expected) => {
    expect(attendanceSchoolYear(year, month)).toBe(expected);
  });

  it("uses the school year while retaining recorded attendance from another roster year", async () => {
    select.mockResolvedValue([
      { student_id: 1, student_name: "School-year student", roster_year: 2026, active: 1, withdrawn_at: null, work_date: null },
      { student_id: 2, student_name: "Historical student", roster_year: 2027, active: 0, withdrawn_at: null, work_date: "2027-01-05", status: "present", attendance_mark: "P" },
      { student_id: 2, student_name: "Historical student", roster_year: 2027, active: 0, withdrawn_at: null, work_date: "2027-01-06", status: "absent", attendance_mark: "A" },
    ]);

    const result = await monthGrid(2027, 1);
    const [sql, args] = select.mock.calls[0];
    expect(args).toEqual(["2027-01-%", 2026, "2027-01-%"]);
    expect(sql).toMatch(/OR EXISTS\s*\(/);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ roster_year: 2026, active: true, marks: {} });
    expect(result[1]).toMatchObject({
      roster_year: 2027,
      active: false,
      marks: { "5": "P", "6": "A" },
    });
  });

  it("detects duplicate names before OCR can assign marks to the wrong roster record", () => {
    expect(hasDuplicateAttendanceNames([
      { student_name: "Alex Smith" },
      { student_name: " alex  smith " },
    ])).toBe(true);
    expect(hasDuplicateAttendanceNames([
      { student_name: "Alex Smith" },
      { student_name: "Alex Jones" },
    ])).toBe(false);
  });
});

import { Hono } from 'hono';
import { GoogleGenAI } from '@google/genai';
import Groq from 'groq-sdk';
import { authMiddleware } from '../middleware/auth.middleware.js';
import {
  getDatabase,
  getUsersCollection,
} from '../database/connection.js';
import { ObjectId } from 'mongodb';

const ai = new Hono();

// Bypass SSL certificate validation errors caused by local network/antivirus inspection on Windows
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// ---------------------------------------------------------------------------
// AI Clients — Groq (primary, generous free tier) + Gemini (fallback)
// ---------------------------------------------------------------------------
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY || '' });
const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

// Groq models (llama-3.1-8b-instant for ultra-fast <100ms streaming responses)
const GROQ_MODELS = ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile', 'llama3-8b-8192'];
// Gemini models (fallback)
const GEMINI_MODELS = ['gemini-2.0-flash', 'gemini-2.0-flash-lite'];

/** Extracts the retry-after seconds from a rate-limit error message */
function extractRetryDelaySecs(errMsg: string): number {
  const match = errMsg?.match(/retry in ([0-9.]+)s/i);
  return match && match[1] ? Math.ceil(parseFloat(match[1])) : 0;
}

// ---------------------------------------------------------------------------
// In-memory context cache — avoids re-querying the DB on every message.
// TTL: 5 minutes per user. Evicted on next request after expiry.
// ---------------------------------------------------------------------------
interface CacheEntry {
  context: Record<string, unknown>;
  expiresAt: number;
}

const contextCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function getCachedContext(userId: string): Record<string, unknown> | null {
  const entry = contextCache.get(userId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    contextCache.delete(userId);
    return null;
  }
  return entry.context;
}

function setCachedContext(userId: string, context: Record<string, unknown>): void {
  contextCache.set(userId, { context, expiresAt: Date.now() + CACHE_TTL_MS });
}

// ---------------------------------------------------------------------------
// Context bundle fetcher
// Collects live data for the requesting user so Gemini can answer accurately.
// Results are cached per user for 5 minutes to reduce DB load.
// ---------------------------------------------------------------------------

async function buildContextBundle(
  userId: string,
  userType: 'student' | 'lecturer' | 'admin',
  institutionId: string,
  email: string
) {
  // Return cached version if still fresh
  const cached = getCachedContext(userId);
  if (cached) return cached;

  const db = getDatabase();
  const usersCol = getUsersCollection();
  const context: Record<string, unknown> = {};

  try {
    // ── Profile ──────────────────────────────────────────────────────────────
    const userDoc = await usersCol.findOne(
      { _id: new ObjectId(userId) },
      {
        projection: {
          'profile.firstName': 1,
          'profile.lastName': 1,
          'profile.studentId': 1,
          'profile.lecturerId': 1,
          'profile.department': 1,
          'profile.year': 1,
          'profile.specialization': 1,
          'profile.universityName': 1,
          'profile.role': 1,
          'lastLoginAt': 1,
        },
      }
    );
    context.profile = userDoc?.profile ?? {};
    const userDocAny = userDoc as any;
    context.lastLogin = userDocAny?.lastLoginAt
      ? new Date(userDocAny.lastLoginAt).toLocaleString()
      : null;

    // ── Institution name ──────────────────────────────────────────────────────
    const institution = await db
      .collection('institutions')
      .findOne(
        { _id: new ObjectId(institutionId) },
        { projection: { name: 1 } }
      );
    context.institutionName = institution?.name ?? 'Your Institution';

    // ── Helper for matching ObjectId or String IDs ───────────────────────────
    const toIdMatch = (idStr: string) => {
      if (!idStr) return idStr;
      return ObjectId.isValid(idStr) ? { $in: [idStr, new ObjectId(idStr)] } : idStr;
    };
    const instMatch = toIdMatch(institutionId);

    // Build schedule query match for lecturer vs student
    let userScheduleMatch: any = {};
    if (userType === 'lecturer') {
      const lecturerObjId = ObjectId.isValid(userId) ? new ObjectId(userId) : userId;
      userScheduleMatch = {
        $or: [
          { lecturerId: userId },
          { lecturerId: lecturerObjId }
        ]
      };
    } else if (userType === 'student') {
      const dept = (userDoc?.profile as any)?.department;
      if (dept) {
        userScheduleMatch = { department: dept };
      }
    }

    const now = new Date();
    const todayISO = now.toISOString().split('T')[0];
    const todayName = now.toLocaleDateString('en-US', { weekday: 'long' });

    const tomorrow = new Date(now.getTime() + 86400000);
    const tomorrowISO = tomorrow.toISOString().split('T')[0];
    const tomorrowName = tomorrow.toLocaleDateString('en-US', { weekday: 'long' });

    const next7Days = new Date(now.getTime() + 7 * 86400000);
    const next7DaysISO = next7Days.toISOString().split('T')[0];

    // Today's schedule
    const todayEntries = await db
      .collection('schedules')
      .find({
        institutionId: instMatch,
        ...userScheduleMatch,
        $or: [
          { date: todayISO },
          { dayOfWeek: todayName },
          { specificDate: { $gte: new Date(todayISO as string), $lt: new Date(now.getTime() + 86400000) } },
        ] as any,
      })
      .sort({ startTime: 1 })
      .limit(10)
      .toArray();

    context.todaySchedule = todayEntries.map((s: any) => ({
      course: s.courseCode || s.courseName || s.title || 'Class',
      time: s.startTime && s.endTime ? `${s.startTime} – ${s.endTime}` : (s.startTime || 'Scheduled'),
      startTimeRaw: s.startTime || '',
      endTimeRaw: s.endTime || '',
      room: s.room || s.venue || '',
      type: s.type || 'Lecture',
      date: s.date || todayISO,
      level: s.level || '',
    }));

    // Tomorrow's schedule
    const tomorrowEntries = await db
      .collection('schedules')
      .find({
        institutionId: instMatch,
        ...userScheduleMatch,
        $or: [
          { date: tomorrowISO },
          { dayOfWeek: tomorrowName },
        ] as any,
      })
      .sort({ startTime: 1 })
      .limit(10)
      .toArray();

    context.tomorrowSchedule = tomorrowEntries.map((s: any) => ({
      course: s.courseCode || s.courseName || s.title || 'Class',
      time: s.startTime && s.endTime ? `${s.startTime} – ${s.endTime}` : (s.startTime || 'Scheduled'),
      room: s.room || s.venue || '',
      type: s.type || 'Lecture',
      date: s.date || tomorrowISO,
      level: s.level || '',
    }));

    // Upcoming schedule (Next 7 days)
    const upcomingEntries = await db
      .collection('schedules')
      .find({
        institutionId: instMatch,
        ...userScheduleMatch,
        date: { $gte: todayISO, $lte: next7DaysISO },
      })
      .sort({ date: 1, startTime: 1 })
      .limit(10)
      .toArray();

    context.upcomingSchedule = upcomingEntries.map((s: any) => ({
      course: s.courseCode || s.courseName || s.title || 'Class',
      date: s.date,
      day: s.dayOfWeek || '',
      time: s.startTime && s.endTime ? `${s.startTime} – ${s.endTime}` : (s.startTime || 'Scheduled'),
      room: s.room || s.venue || '',
      level: s.level || '',
    }));

    // ── Courses (Student & Lecturer) ──────────────────────────────────────────
    const userObjId = ObjectId.isValid(userId) ? new ObjectId(userId) : userId;
    const userMatch = { $or: [{ userId }, { userId: userObjId }] };
    const studentMatch = { $or: [{ studentId: userId }, { studentId: userObjId }] };

    if (userType === 'student') {
      const enrollments = await db
        .collection('course_enrollments')
        .find({ ...studentMatch, institutionId: instMatch })
        .limit(20)
        .toArray();

      let courseIds = enrollments.map((e: any) => ObjectId.isValid(e.courseId) ? new ObjectId(e.courseId) : e.courseId);
      let courses: any[] = [];
      if (courseIds.length > 0) {
        courses = await db
          .collection('courses')
          .find({ _id: { $in: courseIds } })
          .toArray();
      } else {
        // Fallback: match courses for student's department
        const dept = (userDoc?.profile as any)?.department;
        if (dept) {
          courses = await db
            .collection('courses')
            .find({ department: dept, institutionId: instMatch })
            .limit(20)
            .toArray();
        }
      }

      // Collect all lecturer IDs and course codes to resolve lecturer names
      const allLecturerIds: any[] = [];
      courses.forEach((c: any) => {
        if (c.lecturerId) allLecturerIds.push(c.lecturerId);
        if (Array.isArray(c.lecturerIds)) allLecturerIds.push(...c.lecturerIds);
      });

      const uniqueLecturerObjIds = Array.from(new Set(allLecturerIds))
        .map((id: any) => ObjectId.isValid(id) ? new ObjectId(id) : null)
        .filter(Boolean);

      const lecturerDocs = uniqueLecturerObjIds.length
        ? await db
            .collection('users')
            .find(
              { _id: { $in: uniqueLecturerObjIds as ObjectId[] } },
              { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.title': 1, email: 1 } }
            )
            .toArray()
        : [];

      const lecturerNameMap = new Map<string, string>();
      lecturerDocs.forEach((l: any) => {
        const title = l.profile?.title || 'Dr.';
        const name = `${title} ${l.profile?.firstName || ''} ${l.profile?.lastName || ''}`.trim();
        lecturerNameMap.set(l._id.toString(), name);
      });

      // Also check schedules collection for lecturer names associated with course codes
      const courseCodes = courses.map((c: any) => (c.courseCode || c.code || '').toUpperCase()).filter(Boolean);
      const scheduleLecturers = courseCodes.length
        ? await db
            .collection('schedules')
            .find({ courseCode: { $in: courseCodes }, institutionId: instMatch }, { projection: { courseCode: 1, lecturerName: 1 } })
            .toArray()
        : [];

      scheduleLecturers.forEach((s: any) => {
        if (s.courseCode && s.lecturerName) {
          lecturerNameMap.set(s.courseCode.toUpperCase(), s.lecturerName);
        }
      });

      context.enrolledCourses = courses.map((c: any) => {
        const code = (c.courseCode || c.code || '').toUpperCase();
        let lecturerName = lecturerNameMap.get(code) || '';
        if (!lecturerName && c.lecturerId) {
          lecturerName = lecturerNameMap.get(c.lecturerId.toString()) || '';
        }
        if (!lecturerName && Array.isArray(c.lecturerIds) && c.lecturerIds[0]) {
          lecturerName = lecturerNameMap.get(c.lecturerIds[0].toString()) || '';
        }

        return {
          _id: c._id?.toString(),
          name: c.courseName || c.name || '',
          code,
          credits: c.credits || 3,
          level: c.level || '',
          semester: c.semester || '',
          lecturerName: lecturerName || 'Department Faculty',
          description: c.description || '',
        };
      });

      // ── Course Materials (Student) ────────────────────────────────────────────
      const foundCourseIds = courses.map((c: any) => c._id);
      const foundCourseCodes = courses.map((c: any) => (c.courseCode || c.code || '').toUpperCase()).filter(Boolean);
      const dept = (userDoc?.profile as any)?.department;
      const studentLevel = (userDoc?.profile as any)?.level || (userDoc?.profile as any)?.year || '';

      let materialFilter: any = { institutionId: instMatch };
      if (foundCourseIds.length > 0 || foundCourseCodes.length > 0) {
        materialFilter.$or = [
          { courseId: { $in: foundCourseIds } },
          { courseId: { $in: foundCourseIds.map((id: any) => id?.toString()) } },
          { courseCode: { $in: foundCourseCodes } },
          { courseCode: { $in: foundCourseCodes.map((c: string) => c.toLowerCase()) } }
        ];
      } else if (dept) {
        materialFilter.department = dept;
        if (studentLevel) {
          materialFilter.$or = [{ level: studentLevel }, { level: studentLevel.replace(/L$/i, '') }];
        }
      }

      const materials = await db
        .collection('course_materials')
        .find(materialFilter)
        .limit(20)
        .toArray();

      context.courseMaterials = materials.map((m: any) => ({
        id: m._id?.toString(),
        title: m.title || m.fileName || 'Material',
        course: (m.courseCode || m.courseName || '').toUpperCase(),
        type: formatFileType(m.fileType, m.fileName),
        downloadUrl: `/api/course/material/${m._id?.toString()}/download`,
        uploadedBy: m.lecturerName || '',
        uploadedAt: m.createdAt ? new Date(m.createdAt).toLocaleDateString() : '',
      }));
    } else if (userType === 'lecturer') {
      const lecturerObjId = ObjectId.isValid(userId) ? new ObjectId(userId) : userId;
      const courses = await db
        .collection('courses')
        .find({
          $or: [
            { lecturerIds: userId },
            { lecturerIds: lecturerObjId },
            { lecturerId: userId },
            { lecturerId: lecturerObjId },
          ],
          institutionId: instMatch,
        })
        .limit(20)
        .toArray();

      context.teachingCourses = courses.map((c: any) => ({
        id: c._id?.toString(),
        name: c.name,
        code: (c.code || c.courseCode || '').toUpperCase(),
        level: c.level || '',
        credits: c.credits || 3,
        exportUrl: `/api/attendance/courses/${c._id?.toString()}/export`,
      }));
    }

    // ── Attendance & Exam Eligibility (student) ──────────────────────────────
    if (userType === 'student') {
      const [attendanceRecords, presenceRecords] = await Promise.all([
        db.collection('attendance').find({ ...studentMatch, institutionId: instMatch }).toArray(),
        db.collection('session_presence').find({ ...studentMatch, institutionId: instMatch }).toArray(),
      ]);

      const totalClasses = attendanceRecords.length + presenceRecords.length;
      const presentCount =
        attendanceRecords.filter((r: any) => r.status === 'present' || r.status === 'late').length +
        presenceRecords.filter((r: any) => r.presence === 'present' || r.presence === 'late').length;

      const absentCount = Math.max(0, totalClasses - presentCount);
      const overallRate = totalClasses > 0 ? Math.round((presentCount / totalClasses) * 100) : 100;

      // Per-course breakdown
      const courseAttendanceMap: Record<string, { total: number; present: number; absent: number }> = {};
      [...attendanceRecords, ...presenceRecords].forEach((r: any) => {
        const code = (r.courseCode || r.title || 'General').toUpperCase();
        if (!courseAttendanceMap[code]) {
          courseAttendanceMap[code] = { total: 0, present: 0, absent: 0 };
        }
        courseAttendanceMap[code].total += 1;
        if (r.status === 'present' || r.status === 'late' || r.presence === 'present' || r.presence === 'late') {
          courseAttendanceMap[code].present += 1;
        } else {
          courseAttendanceMap[code].absent += 1;
        }
      });

      const courseBreakdown = Object.entries(courseAttendanceMap).map(([code, stats]) => {
        const rate = stats.total > 0 ? Math.round((stats.present / stats.total) * 100) : 100;
        const status = rate >= 75 ? 'Good standing (Eligible for exams)' : '⚠️ Low attendance (<75% threshold)';
        return {
          courseCode: code,
          attended: stats.present,
          total: stats.total,
          absent: stats.absent,
          percentage: rate,
          status,
        };
      });

      context.attendance = {
        totalClasses,
        attended: presentCount,
        absent: absentCount,
        percentage: overallRate,
        examEligible: overallRate >= 75,
        courseBreakdown,
      };
    }

    // ── Wallet + payments + fee catalog (student) ─────────────────────────────
    if (userType === 'student') {
      const [wallet, pendingPayments, payableCatalog, paidServices] = await Promise.all([
        db.collection('wallets').findOne(userMatch, { projection: { balance: 1 } }),
        db.collection('payments').find({ ...userMatch, status: 'pending', institutionId: instMatch }).limit(10).toArray(),
        db.collection('payable_items').find({ institutionId: instMatch, status: 'active' }).limit(20).toArray(),
        db.collection('service_payments').find({ ...userMatch, institutionId: instMatch }).limit(20).toArray(),
      ]);

      context.walletBalance = wallet?.balance ?? 0;

      context.pendingPayments = pendingPayments.map((p: any) => ({
        description: p.description || p.itemName || 'Payment',
        amount: p.amount,
        dueDate: p.dueDate ? new Date(p.dueDate).toLocaleDateString() : null,
      }));

      const paidServiceTypes = new Set(paidServices.map((s: any) => s.serviceType || s.description));

      context.payableCatalog = payableCatalog.map((item: any) => {
        const isPaid = paidServiceTypes.has(item.category) || paidServiceTypes.has(item.title);
        return {
          title: item.title,
          category: item.category || 'general',
          amount: item.fixedAmount ? `₦${Number(item.fixedAmount).toLocaleString()}` : 'Flexible',
          status: isPaid ? 'Paid ✅' : 'Unpaid ❌',
        };
      });
    }

    // ── GPA (student) ─────────────────────────────────────────────────────────
    if (userType === 'student') {
      const gpaRecord = await db
        .collection('gpa_records')
        .findOne({ ...studentMatch, institutionId: instMatch }, { projection: { cgpa: 1, currentGpa: 1, classification: 1 } });
      context.gpa = gpaRecord
        ? {
            cgpa: gpaRecord.cgpa ?? gpaRecord.currentGpa,
            classification: gpaRecord.classification,
          }
        : null;
    }

    // ── Assignments (student) ───────────────────────────────────────────────────
    if (userType === 'student') {
      const foundCourseIds = (context.enrolledCourses as any[] ?? []).map((c: any) => c._id).filter(Boolean);
      const foundCourseCodes = (context.enrolledCourses as any[] ?? []).map((c: any) => (c.code || '').toUpperCase()).filter(Boolean);
      const dept = (userDoc?.profile as any)?.department;
      const studentLevel = (userDoc?.profile as any)?.level || (userDoc?.profile as any)?.year || '';

      let assignmentFilter: any = { institutionId: instMatch };
      if (foundCourseIds.length > 0 || foundCourseCodes.length > 0) {
        assignmentFilter.$or = [
          { courseId: { $in: foundCourseIds } },
          { courseId: { $in: foundCourseIds.map((id: any) => id?.toString()) } },
          { courseCode: { $in: foundCourseCodes } },
          { courseCode: { $in: foundCourseCodes.map((c: string) => c.toLowerCase()) } }
        ];
      } else if (dept) {
        assignmentFilter.department = dept;
        if (studentLevel) {
          assignmentFilter.$or = [{ level: studentLevel }, { level: studentLevel.replace(/L$/i, '') }];
        }
      }

      const assignments = await db
        .collection('assignments')
        .find(assignmentFilter)
        .sort({ deadline: 1, dueDate: 1, createdAt: -1 })
        .limit(15)
        .toArray();

      // Check student submissions
      const assignmentIds = assignments.map((a: any) => a._id?.toString()).filter(Boolean);
      const submissions = assignmentIds.length
        ? await db
            .collection('assignment_submissions')
            .find({ ...studentMatch, assignmentId: { $in: assignmentIds } })
            .toArray()
        : [];

      const submittedMap = new Set(submissions.map((s: any) => s.assignmentId?.toString()));

      context.assignmentsList = assignments.map((a: any) => {
        const rawDeadline = a.deadline || a.dueDate;
        let formattedDeadline = 'No deadline set';
        if (rawDeadline) {
          const d = new Date(rawDeadline);
          if (!isNaN(d.getTime())) {
            formattedDeadline = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
          }
        }
        const isSubmitted = submittedMap.has(a._id?.toString());

        return {
          id: a._id?.toString(),
          title: a.title || 'Assignment',
          courseCode: (a.courseCode || a.course || '').toUpperCase(),
          description: a.description || '',
          deadline: formattedDeadline,
          lecturerName: a.lecturerName || '',
          status: isSubmitted ? 'Submitted ✅' : 'Pending ⏳',
        };
      });

      // ── Quizzes / Tests (Student) ──────────────────────────────────────────────
      let quizFilter: any = { institutionId: instMatch };
      if (foundCourseIds.length > 0 || foundCourseCodes.length > 0) {
        quizFilter.$or = [
          { courseId: { $in: foundCourseIds } },
          { courseId: { $in: foundCourseIds.map((id: any) => id?.toString()) } },
          { courseCode: { $in: foundCourseCodes } },
          { courseCode: { $in: foundCourseCodes.map((c: string) => c.toLowerCase()) } }
        ];
      } else if (dept) {
        quizFilter.department = dept;
        if (studentLevel) {
          quizFilter.$or = [{ level: studentLevel }, { level: studentLevel.replace(/L$/i, '') }];
        }
      }

      const quizzes = await db
        .collection('quizzes')
        .find(quizFilter)
        .sort({ endDate: -1, createdAt: -1 })
        .limit(15)
        .toArray();

      // Check student attempts
      const quizIds = quizzes.map((q: any) => q._id?.toString()).filter(Boolean);
      const attempts = quizIds.length
        ? await db
            .collection('quiz_attempts')
            .find({ ...studentMatch, quizId: { $in: quizIds } })
            .toArray()
        : [];

      const attemptMap = new Map<string, any>();
      attempts.forEach((att: any) => {
        attemptMap.set(att.quizId?.toString(), att);
      });

      context.quizzesList = quizzes.map((q: any) => {
        const attempt = attemptMap.get(q._id?.toString());
        const startDate = q.startDate ? new Date(q.startDate) : null;
        const endDate = q.endDate ? new Date(q.endDate) : null;

        let timingStatus = 'Active / Open';
        if (endDate && now > endDate) {
          timingStatus = 'Closed / Expired';
        } else if (startDate && now < startDate) {
          timingStatus = 'Scheduled / Upcoming';
        }

        let studentStatus = attempt ? `Attempted (${attempt.score ?? 0}/${q.totalPoints || '–'} pts)` : 'Not Taken Yet';
        if (timingStatus === 'Closed / Expired' && !attempt) {
          studentStatus = 'Closed / Missed';
        }

        return {
          id: q._id?.toString(),
          title: q.title || 'Quiz/Test',
          courseCode: (q.courseCode || '').toUpperCase(),
          timeLimit: q.timeLimit ? `${q.timeLimit} mins` : 'No time limit',
          questionCount: Array.isArray(q.questions) ? q.questions.length : 0,
          startDate: startDate ? startDate.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Open',
          endDate: endDate ? endDate.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'No end date',
          timingStatus,
          studentStatus,
        };
      });

      // ── Exam Timetable (Card 2.5) ──────────────────────────────────────────
      const examEntries = await db
        .collection('schedules')
        .find({
          institutionId: instMatch,
          ...userScheduleMatch,
          $or: [
            { type: { $in: ['Exam', 'Midterm', 'Final Exam', 'Test'] } },
            { isExam: true },
            { title: { $regex: /exam|midterm|final/i } },
            { courseName: { $regex: /exam|midterm/i } },
          ] as any,
        })
        .sort({ date: 1, startTime: 1 })
        .limit(10)
        .toArray();

      context.examSchedule = examEntries.map((s: any) => ({
        course: (s.courseCode || s.courseName || s.title || 'Exam').toUpperCase(),
        type: s.type || 'Exam',
        date: s.date || (s.specificDate ? new Date(s.specificDate).toLocaleDateString() : 'TBA'),
        time: s.startTime && s.endTime ? `${s.startTime} – ${s.endTime}` : (s.startTime || 'TBA'),
        room: s.room || s.venue || 'TBA',
      }));

      // ── Combined "Due This Week" Timeline (Card 2.6) ─────────────────────
      const sevenDaysFromNow = new Date(now.getTime() + 7 * 86400000);

      const pendingDueAssignments = ((context.assignmentsList as any[]) ?? [])
        .filter((a: any) => {
          if (a.status?.includes('Submitted')) return false;
          if (!a.deadline || a.deadline === 'No deadline set') return false;
          const d = new Date(a.deadline);
          return !isNaN(d.getTime()) && d >= now && d <= sevenDaysFromNow;
        })
        .map((a: any) => ({
          itemType: 'Assignment',
          title: a.title,
          courseCode: a.courseCode,
          dueDate: a.deadline,
          rawDate: new Date(a.deadline).getTime(),
          status: 'Pending Submission ⏳',
        }));

      const pendingDueQuizzes = ((context.quizzesList as any[]) ?? [])
        .filter((q: any) => {
          if (q.studentStatus?.includes('Attempted')) return false;
          if (q.timingStatus === 'Closed / Expired') return false;
          if (!q.endDate || q.endDate === 'No end date') return false;
          const d = new Date(q.endDate);
          return !isNaN(d.getTime()) && d >= now && d <= sevenDaysFromNow;
        })
        .map((q: any) => ({
          itemType: 'Quiz / Test',
          title: q.title,
          courseCode: q.courseCode,
          dueDate: q.endDate,
          rawDate: new Date(q.endDate).getTime(),
          status: q.timingStatus,
        }));

      const combinedDueItems = [...pendingDueAssignments, ...pendingDueQuizzes].sort((a, b) => a.rawDate - b.rawDate);
      context.dueThisWeek = combinedDueItems;
    }

    // ── Recent unread notifications ────────────────────────────────────────────
    const recentNotifications = await db
      .collection('notifications')
      .find({ ...userMatch, read: { $ne: true } })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    context.unreadNotifications = recentNotifications.map((n: any) => ({
      message: n.message || n.title || n.body,
      time: n.createdAt ? new Date(n.createdAt).toLocaleDateString() : null,
    }));

    // ── Announcements (Institution-wide & Course-specific) ─────────────────────
    let courseAnnounceFilter: any = { institutionId: instMatch };
    const enrolledCourseCodes = (context.enrolledCourses as any[] ?? []).map((c: any) => (c.code || '').toUpperCase()).filter(Boolean);

    if (userType === 'student' && enrolledCourseCodes.length > 0) {
      courseAnnounceFilter.$or = [
        { courseCode: { $in: enrolledCourseCodes } },
        { courseCode: { $in: enrolledCourseCodes.map((c: string) => c.toLowerCase()) } }
      ];
    } else if (userType === 'student') {
      const dept = (userDoc?.profile as any)?.department;
      if (dept) courseAnnounceFilter.department = dept;
    }

    const [instAnnouncements, courseAnnouncements] = await Promise.all([
      db.collection('announcements')
        .find({ institutionId: instMatch })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      db.collection('course_announcements')
        .find(courseAnnounceFilter)
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    ]);

    const combinedAnnouncements = [
      ...courseAnnouncements.map((ca: any) => ({
        type: 'course',
        courseCode: (ca.courseCode || ca.course || '').toUpperCase(),
        title: ca.courseCode ? `[${ca.courseCode.toUpperCase()}] Course Announcement` : 'Course Announcement',
        message: ca.message || ca.title || ca.body || '',
        postedBy: ca.lecturerName || 'Lecturer',
        date: ca.createdAt ? new Date(ca.createdAt).toLocaleDateString() : '',
      })),
      ...instAnnouncements.map((ia: any) => ({
        type: 'institution',
        courseCode: '',
        title: ia.title || 'Institution Announcement',
        message: ia.body || ia.message || '',
        postedBy: 'Institution Admin',
        date: ia.createdAt ? new Date(ia.createdAt).toLocaleDateString() : '',
      })),
    ];

    context.recentAnnouncements = combinedAnnouncements;

    // ── Lecturer: ungraded submissions + upcoming quiz deadlines ──────────────
    if (userType === 'lecturer') {
      const lecturerObjId = ObjectId.isValid(userId) ? new ObjectId(userId) : userId;
      const myAssignments = await db
        .collection('assignments')
        .find(
          {
            $or: [
              { lecturerId: userId },
              { lecturerId: lecturerObjId },
              { lecturerIds: userId },
              { lecturerIds: lecturerObjId },
            ],
            institutionId: instMatch,
          },
          { projection: { _id: 1, title: 1, description: 1, maxScore: 1, courseCode: 1, deadline: 1 } }
        )
        .limit(20)
        .toArray();

      const assignmentMap = new Map<string, any>();
      myAssignments.forEach((a: any) => assignmentMap.set(a._id.toString(), a));
      const assignmentIds = Array.from(assignmentMap.keys());

      context.myAssignmentsList = myAssignments.map((a: any) => ({
        assignmentId: a._id.toString(),
        title: a.title || 'Assignment',
        questionPrompt: a.description || 'No description or prompt provided',
        maxScore: Number(a.maxScore ?? 100),
        courseCode: (a.courseCode || '').toUpperCase(),
        deadline: a.deadline ? new Date(a.deadline).toLocaleDateString() : 'No deadline',
      }));

      if (assignmentIds.length > 0) {
        const allSubmissionsDocs = await db
          .collection('assignment_submissions')
          .find({ assignmentId: { $in: assignmentIds } })
          .sort({ createdAt: -1 })
          .limit(25)
          .toArray();

        context.ungradedSubmissions = allSubmissionsDocs.filter((s: any) => s.score === undefined || s.score === null).length;
        context.allStudentSubmissions = allSubmissionsDocs.map((sub: any) => {
          const parentAssign = assignmentMap.get(sub.assignmentId?.toString());
          const maxPts = Number(parentAssign?.maxScore ?? sub.maxScore ?? 100);
          return {
            submissionId: sub._id?.toString(),
            assignmentTitle: parentAssign?.title || sub.assignmentTitle || sub.title || 'Assignment',
            questionPrompt: parentAssign?.description || 'No question prompt description',
            maxScore: maxPts,
            courseCode: (sub.courseCode || parentAssign?.courseCode || '').toUpperCase(),
            studentName: sub.studentName || sub.name || 'Student',
            studentId: sub.studentId || '',
            content: sub.content || sub.comment || sub.answerText || sub.fileUrl || sub.submissionText || 'Submitted work attached',
            submittedAt: sub.submittedAt ? new Date(sub.submittedAt).toLocaleDateString() : (sub.createdAt ? new Date(sub.createdAt).toLocaleDateString() : ''),
            currentScore: sub.score !== undefined && sub.score !== null ? `${sub.score} / ${maxPts} pts` : 'Ungraded',
            isGraded: sub.score !== undefined && sub.score !== null,
          };
        });
      } else {
        context.ungradedSubmissions = 0;
        context.allStudentSubmissions = [];
      }

      const upcomingQuizzes = await db
        .collection('quizzes')
        .find(
          {
            $or: [
              { lecturerId: userId },
              { lecturerId: lecturerObjId }
            ],
            institutionId: instMatch,
            endDate: { $gte: now }
          },
          { projection: { title: 1, endDate: 1, courseId: 1 } }
        )
        .sort({ endDate: 1 })
        .limit(5)
        .toArray();
      context.upcomingQuizzes = upcomingQuizzes.map((q: any) => ({
        title: q.title,
        deadline: new Date(q.endDate).toLocaleDateString(),
      }));

      // Card 4.3: Absent students today for lecturer's classes
      const todayLecturerAttendance = await db.collection('attendances').find({
        institutionId: instMatch,
        date: todayISO,
        status: { $in: ['absent', 'missed'] }
      }).limit(30).toArray();

      if (todayLecturerAttendance.length > 0) {
        const absentStudentIds = [...new Set(todayLecturerAttendance.map((a: any) => a.studentId?.toString()).filter(Boolean))];
        const absentStudentObjIds = absentStudentIds
          .map((id: string) => ObjectId.isValid(id) ? new ObjectId(id) : null)
          .filter(Boolean) as ObjectId[];

        const absentDocs = absentStudentObjIds.length
          ? await usersCol.find({ _id: { $in: absentStudentObjIds } } as any, { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1, 'profile.department': 1 } }).toArray()
          : [];

        const absentMap = new Map<string, any>();
        absentDocs.forEach((s: any) => absentMap.set(s._id.toString(), s));

        context.absentStudentsToday = todayLecturerAttendance.map((att: any) => {
          const student = absentMap.get(att.studentId?.toString());
          return {
            name: student ? `${student.profile?.firstName || ''} ${student.profile?.lastName || ''}`.trim() : (att.studentName || 'Student'),
            studentId: student?.profile?.studentId || att.studentId || '',
            courseCode: (att.courseCode || att.course || 'Class').toUpperCase(),
            department: student?.profile?.department || att.department || '',
          };
        });
      } else {
        context.absentStudentsToday = [];
      }

      // Card 4.4: Quiz & test score averages for lecturer's courses
      const myQuizzes = await db.collection('quizzes').find({
        $or: [{ lecturerId: userId }, { lecturerId: lecturerObjId }],
        institutionId: instMatch
      }, { projection: { _id: 1, title: 1, courseCode: 1, totalPoints: 1 } }).toArray();

      const quizIdStrings = myQuizzes.map((q: any) => q._id.toString());
      if (quizIdStrings.length > 0) {
        const attemptsAgg = await db.collection('quiz_attempts').aggregate([
          { $match: { quizId: { $in: quizIdStrings } } },
          { $group: {
              _id: '$quizId',
              avgScore: { $avg: '$score' },
              minScore: { $min: '$score' },
              maxScore: { $max: '$score' },
              totalAttempts: { $sum: 1 }
            }
          }
        ]).toArray();

        const statsMap = new Map<string, any>();
        attemptsAgg.forEach((agg: any) => statsMap.set(agg._id, agg));

        context.quizAverageScores = myQuizzes.map((q: any) => {
          const stats = statsMap.get(q._id.toString());
          const totalPoints = q.totalPoints || 100;
          const avg = stats ? Math.round((stats.avgScore || 0) * 10) / 10 : 0;
          const percentage = stats ? Math.round((avg / totalPoints) * 100) : 0;
          return {
            title: q.title || 'Quiz',
            courseCode: (q.courseCode || '').toUpperCase(),
            averageScore: stats ? `${avg} / ${totalPoints} pts (${percentage}%)` : 'No attempts recorded yet',
            highestScore: stats ? `${stats.maxScore} pts` : '–',
            lowestScore: stats ? `${stats.minScore} pts` : '–',
            totalAttempts: stats ? stats.totalAttempts : 0,
          };
        });
      } else {
        context.quizAverageScores = [];
      }

      // Card 4.7: Low scoring students (< 50% pass threshold) for lecturer's quizzes and assignments
      const lowScorerDocs: any[] = [];

      // Check quiz attempts
      if (quizIdStrings.length > 0) {
        const lowQuizAttempts = await db.collection('quiz_attempts').find({
          quizId: { $in: quizIdStrings },
          score: { $ne: null }
        }).limit(50).toArray();

        lowQuizAttempts.forEach((att: any) => {
          const parentQuiz = myQuizzes.find((q: any) => q._id.toString() === att.quizId);
          const totalPts = Number(parentQuiz?.totalPoints || att.totalPoints || 100);
          const scoreVal = Number(att.score || 0);
          const pct = totalPts > 0 ? Math.round((scoreVal / totalPts) * 100) : 0;
          if (pct < 50) {
            lowScorerDocs.push({
              type: 'Quiz / Test',
              itemTitle: parentQuiz?.title || 'Quiz',
              itemId: att.quizId,
              courseCode: (parentQuiz?.courseCode || '').toUpperCase(),
              studentName: att.studentName || 'Student',
              studentId: att.studentId || '',
              studentEmail: att.studentEmail || '',
              score: `${scoreVal} / ${totalPts} pts (${pct}%)`,
              passMark: `50% (${Math.round(totalPts * 0.5)} pts)`,
            });
          }
        });
      }

      // Check assignment submissions
      if (assignmentIds.length > 0) {
        const lowAssignSubmissions = await db.collection('assignment_submissions').find({
          assignmentId: { $in: assignmentIds },
          score: { $exists: true, $ne: null }
        }).limit(50).toArray();

        lowAssignSubmissions.forEach((sub: any) => {
          const parentAssign = assignmentMap.get(sub.assignmentId?.toString());
          const maxPts = Number(parentAssign?.maxScore ?? sub.maxScore ?? 100);
          const scoreVal = Number(sub.score || 0);
          const pct = maxPts > 0 ? Math.round((scoreVal / maxPts) * 100) : 0;
          if (pct < 50) {
            lowScorerDocs.push({
              type: 'Assignment',
              itemTitle: parentAssign?.title || sub.assignmentTitle || 'Assignment',
              itemId: sub.assignmentId,
              courseCode: (sub.courseCode || parentAssign?.courseCode || '').toUpperCase(),
              studentName: sub.studentName || 'Student',
              studentId: sub.studentId || '',
              studentEmail: sub.studentEmail || '',
              score: `${scoreVal} / ${maxPts} pts (${pct}%)`,
              passMark: `50% (${Math.round(maxPts * 0.5)} pts)`,
            });
          }
        });
      }

      context.lowScorersList = lowScorerDocs;

      // Unsubmitted / missing assessment students
      const dept = userDoc?.profile?.department || '';
      const unsubmittedDocs: any[] = [];
      const deptStudentsList = await db.collection('users').find({
        userType: 'student',
        institutionId: instMatch,
        'profile.department': dept,
        status: { $in: ['active', 'pending'] }
      }, { projection: { _id: 1, email: 1, 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1 } }).limit(50).toArray();

      if (deptStudentsList.length > 0) {
        if (assignmentIds.length > 0) {
          const allSubs = await db.collection('assignment_submissions').find({ assignmentId: { $in: assignmentIds } }).toArray();
          myAssignments.forEach((assign: any) => {
            const assignSubSet = new Set(allSubs.filter(s => s.assignmentId === assign._id.toString()).map(s => s.studentId?.toString()));
            deptStudentsList.forEach((st: any) => {
              if (!assignSubSet.has(st._id.toString()) && !assignSubSet.has(st.profile?.studentId)) {
                unsubmittedDocs.push({
                  type: 'Assignment',
                  itemTitle: assign.title || 'Assignment',
                  itemId: assign._id.toString(),
                  courseCode: (assign.courseCode || '').toUpperCase(),
                  studentName: `${st.profile?.firstName || ''} ${st.profile?.lastName || ''}`.trim() || 'Student',
                  studentId: st.profile?.studentId || st._id.toString(),
                  status: 'Missing / Not Submitted ⚠️',
                  deadline: assign.deadline ? new Date(assign.deadline).toLocaleDateString() : 'Overdue',
                });
              }
            });
          });
        }

        if (quizIdStrings.length > 0) {
          const allAttempts = await db.collection('quiz_attempts').find({ quizId: { $in: quizIdStrings } }).toArray();
          myQuizzes.forEach((quiz: any) => {
            const quizAttemptSet = new Set(allAttempts.filter(a => a.quizId === quiz._id.toString()).map(a => a.studentId?.toString()));
            deptStudentsList.forEach((st: any) => {
              if (!quizAttemptSet.has(st._id.toString()) && !quizAttemptSet.has(st.profile?.studentId)) {
                unsubmittedDocs.push({
                  type: 'Quiz / Test',
                  itemTitle: quiz.title || 'Quiz',
                  itemId: quiz._id.toString(),
                  courseCode: (quiz.courseCode || '').toUpperCase(),
                  studentName: `${st.profile?.firstName || ''} ${st.profile?.lastName || ''}`.trim() || 'Student',
                  studentId: st.profile?.studentId || st._id.toString(),
                  status: 'No Attempt Recorded ⚠️',
                  deadline: quiz.deadline ? new Date(quiz.deadline).toLocaleDateString() : 'Overdue',
                });
              }
            });
          });
        }
      }

      context.unsubmittedStudentsList = unsubmittedDocs;
    }

    // ── Admin: institution-wide stats ─────────────────────────────────────────
    if (userType === 'admin') {
      const [totalStudents, totalLecturers, totalCourses, pendingUsers, suspendedUsers, recentStudents] =
        await Promise.all([
          usersCol.countDocuments({ institutionId: instMatch, userType: 'student' } as any),
          usersCol.countDocuments({ institutionId: instMatch, userType: 'lecturer' } as any),
          db.collection('courses').countDocuments({ institutionId: instMatch }),
          usersCol.countDocuments({ institutionId: instMatch, status: 'pending' } as any),
          usersCol.countDocuments({ institutionId: instMatch, status: 'suspended' } as any),
          usersCol
            .find(
              { institutionId: instMatch, userType: 'student' } as any,
              { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1, 'profile.department': 1, 'profile.year': 1, createdAt: 1 } }
            )
            .sort({ createdAt: -1 })
            .limit(5)
            .toArray(),
        ]);

      // Department & Year breakdown for admission stats (Card 1.8)
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const [todayRegCount, deptAgg, yearAgg] = await Promise.all([
        usersCol.countDocuments({ institutionId: instMatch, userType: 'student', createdAt: { $gte: startOfToday } } as any),
        usersCol.aggregate([
          { $match: { institutionId: instMatch, userType: 'student' } },
          { $group: { _id: '$profile.department', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]).toArray(),
        usersCol.aggregate([
          { $match: { institutionId: instMatch, userType: 'student' } },
          { $group: { _id: '$profile.year', count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]).toArray(),
      ]);

      context.adminStats = {
        totalStudents,
        totalLecturers,
        totalCourses,
        pendingUsers,
        suspendedUsers,
        registeredToday: todayRegCount,
      };

      context.studentsByDepartment = deptAgg.map((d: any) => ({
        department: d._id || 'Unassigned',
        count: d.count,
      }));

      context.studentsByYear = yearAgg.map((y: any) => ({
        year: y._id || 'Unassigned',
        count: y.count,
      }));

      context.recentlyRegistered = recentStudents.map((s: any) => ({
        name: `${s.profile?.firstName || ''} ${s.profile?.lastName || ''}`.trim(),
        studentId: s.profile?.studentId || '',
        department: s.profile?.department || '',
        year: s.profile?.year || '',
        registeredAt: s.createdAt ? new Date(s.createdAt).toLocaleDateString() : '',
      }));

      // Courses with no lecturer assigned
      const unassignedCourses = await db
        .collection('courses')
        .find(
          { institutionId: instMatch, $or: [{ lecturerId: { $exists: false } }, { lecturerId: null }, { lecturerId: '' }] },
          { projection: { courseCode: 1, courseName: 1, department: 1, level: 1 } }
        )
        .limit(20)
        .toArray();

      context.unassignedCourses = unassignedCourses.map((c: any) => ({
        code: c.courseCode || '',
        name: c.courseName || '',
        department: c.department || '',
        level: c.level || '',
      }));

      // ── Finance: revenue + outstanding fees ──────────────────────────────────
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const [pendingPaymentsCount, revenueAgg, revenueAllTimeAgg] = await Promise.all([
        db.collection('payments').countDocuments({ institutionId: instMatch, status: { $in: ['pending', 'unpaid'] } }),
        db.collection('payments').aggregate([
          { $match: { institutionId: instMatch, status: { $in: ['paid', 'completed', 'success'] }, createdAt: { $gte: startOfMonth } } },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ]).toArray(),
        db.collection('payments').aggregate([
          { $match: { institutionId: instMatch, status: { $in: ['paid', 'completed', 'success'] } } },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ]).toArray(),
      ]);

      context.financeStats = {
        pendingPayments: pendingPaymentsCount,
        revenueThisMonth: revenueAgg[0]?.total ?? 0,
        revenueAllTime: revenueAllTimeAgg[0]?.total ?? 0,
      };

      // ── Students who owe fees (service_payments with unpaid/pending status) ──
      // Strategy: find students who appear in payable_items but NOT in service_payments (paid),
      // OR who have explicit pending/unpaid service_payments records.
      const outstandingServicePayments = await db
        .collection('service_payments')
        .find(
          { institutionId: instMatch, status: { $in: ['pending', 'unpaid', 'failed'] } },
          { projection: { userId: 1, serviceType: 1, amount: 1, description: 1, createdAt: 1 } }
        )
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray();

      // Resolve student names for outstanding payments
      if (outstandingServicePayments.length > 0) {
        const feeStudentIds = [...new Set(outstandingServicePayments.map((p: any) => p.userId?.toString()).filter(Boolean))];
        const feeStudentObjIds = feeStudentIds
          .map((id: string) => ObjectId.isValid(id) ? new ObjectId(id) : null)
          .filter(Boolean) as ObjectId[];

        const feeStudentDocs = feeStudentObjIds.length
          ? await usersCol.find(
              { _id: { $in: feeStudentObjIds } } as any,
              { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1, 'profile.department': 1, 'profile.year': 1 } }
            ).toArray()
          : [];

        const feeStudentMap = new Map<string, any>();
        feeStudentDocs.forEach((s: any) => feeStudentMap.set(s._id.toString(), s));

        context.studentsWithOutstandingFees = outstandingServicePayments.map((p: any) => {
          const student = feeStudentMap.get(p.userId?.toString());
          return {
            name: student ? `${student.profile?.firstName || ''} ${student.profile?.lastName || ''}`.trim() : 'Unknown',
            studentId: student?.profile?.studentId || '',
            department: student?.profile?.department || '',
            year: student?.profile?.year || '',
            feeType: p.description || p.serviceType || 'School Fee',
            amount: p.amount ? `₦${Number(p.amount).toLocaleString()}` : '–',
            status: p.status || 'pending',
          };
        });
      } else {
        context.studentsWithOutstandingFees = [];
      }

      // ── Students with zero or very low wallet balance ──────────────────────
      const lowBalanceWallets = await db
        .collection('wallets')
        .find(
          { institutionId: instMatch, balance: { $lt: 5000 } },
          { projection: { userId: 1, balance: 1 } }
        )
        .sort({ balance: 1 })
        .limit(20)
        .toArray();

      if (lowBalanceWallets.length > 0) {
        const lowBalUserIds = lowBalanceWallets
          .map((w: any) => ObjectId.isValid(w.userId?.toString()) ? new ObjectId(w.userId.toString()) : null)
          .filter(Boolean) as ObjectId[];

        const lowBalStudentDocs = await usersCol.find(
          { _id: { $in: lowBalUserIds }, userType: 'student' } as any,
          { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1, 'profile.department': 1 } }
        ).toArray();

        const lowBalStudentMap = new Map<string, any>();
        lowBalStudentDocs.forEach((s: any) => lowBalStudentMap.set(s._id.toString(), s));

        context.lowBalanceStudents = lowBalanceWallets
          .map((w: any) => {
            const student = lowBalStudentMap.get(w.userId?.toString());
            if (!student) return null;
            return {
              name: `${student.profile?.firstName || ''} ${student.profile?.lastName || ''}`.trim(),
              studentId: student.profile?.studentId || '',
              department: student.profile?.department || '',
              balance: `₦${Number(w.balance ?? 0).toLocaleString()}`,
            };
          })
          .filter(Boolean);
      } else {
        context.lowBalanceStudents = [];
      }

      // ── Today's attendance summary + by department ─────────────────────────
      const [todayAttendanceCount, todayDistinctStudents] = await Promise.all([
        db.collection('attendances').countDocuments({ institutionId: instMatch, date: todayISO }),
        db.collection('attendances').distinct('studentId', { institutionId: instMatch, date: todayISO }),
      ]);

      context.todayAttendanceSummary = {
        totalRecords: todayAttendanceCount,
        distinctStudents: todayDistinctStudents.length,
        date: todayISO,
      };

      // Attendance by department today
      const deptAttendanceAgg = await db.collection('attendances').aggregate([
        { $match: { institutionId: instMatch, date: todayISO } },
        { $group: { _id: '$department', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]).toArray();

      context.attendanceByDepartment = deptAttendanceAgg.map((d: any) => ({
        department: d._id || 'Unknown',
        presentToday: d.count,
      }));

      // ── At-risk students (below 75% attendance threshold) ─────────────────
      // Get attendance percentage per student and find those below 75%
      const attendanceSummaryAgg = await db.collection('attendances').aggregate([
        { $match: { institutionId: instMatch } },
        { $group: {
            _id: '$studentId',
            totalRecords: { $sum: 1 },
            presentCount: { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
            department: { $first: '$department' },
          }
        },
        { $addFields: { percentage: { $multiply: [{ $divide: ['$presentCount', { $max: ['$totalRecords', 1] }] }, 100] } } },
        { $match: { percentage: { $lt: 75 } } },
        { $sort: { percentage: 1 } },
        { $limit: 20 },
      ]).toArray();

      if (attendanceSummaryAgg.length > 0) {
        const atRiskIds = attendanceSummaryAgg
          .map((a: any) => ObjectId.isValid(a._id?.toString()) ? new ObjectId(a._id.toString()) : null)
          .filter(Boolean) as ObjectId[];

        const atRiskStudentDocs = await usersCol.find(
          { _id: { $in: atRiskIds } } as any,
          { projection: { 'profile.firstName': 1, 'profile.lastName': 1, 'profile.studentId': 1, 'profile.department': 1, 'profile.year': 1 } }
        ).toArray();

        const atRiskMap = new Map<string, any>();
        atRiskStudentDocs.forEach((s: any) => atRiskMap.set(s._id.toString(), s));

        context.atRiskStudents = attendanceSummaryAgg.map((a: any) => {
          const student = atRiskMap.get(a._id?.toString());
          return {
            name: student ? `${student.profile?.firstName || ''} ${student.profile?.lastName || ''}`.trim() : 'Unknown',
            studentId: student?.profile?.studentId || '',
            department: a.department || student?.profile?.department || '',
            year: student?.profile?.year || '',
            attendancePercentage: Math.round(a.percentage),
            presentCount: a.presentCount,
            totalClasses: a.totalRecords,
          };
        });
      } else {
        context.atRiskStudents = [];
      }
    }
  } catch (err) {
    console.error('[AI context bundle] Error fetching context:', err);
  }

  setCachedContext(userId, context);
  return context;
}

/** Formats technical MIME types into clean human-readable file types */
function formatFileType(fileType?: string, fileName?: string): string {
  const str = `${fileType || ''} ${fileName || ''}`.toLowerCase();
  if (str.includes('wordprocessingml') || str.includes('docx') || str.includes('doc')) return 'DOCX Document';
  if (str.includes('pdf')) return 'PDF Document';
  if (str.includes('presentationml') || str.includes('pptx') || str.includes('ppt')) return 'PPTX Presentation';
  if (str.includes('spreadsheetml') || str.includes('xlsx') || str.includes('xls')) return 'Excel Spreadsheet';
  if (str.includes('image') || str.includes('png') || str.includes('jpg') || str.includes('jpeg')) return 'Image File';
  if (str.includes('zip') || str.includes('rar')) return 'Archive File';
  return 'Study Document';
}

// ---------------------------------------------------------------------------
// System prompt builders
// ---------------------------------------------------------------------------

/** Parses time strings like "08:00", "8:00 AM", "14:30" into total minutes from 00:00 */
function parseTimeToMinutes(timeStr: string): number | null {
  if (!timeStr) return null;
  const cleaned = timeStr.trim().toUpperCase();
  const match = cleaned.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!match || !match[1] || !match[2]) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const ampm = match[3] ? match[3].toUpperCase() : null;

  if (ampm === 'PM' && hours < 12) hours += 12;
  if (ampm === 'AM' && hours === 12) hours = 0;

  return hours * 60 + minutes;
}

/** Computes class status (Ended / Completed, Ongoing, or Upcoming) relative to current time */
function getClassTimingStatus(startTimeStr: string, endTimeStr: string, now: Date): { statusLabel: string } {
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const startMin = parseTimeToMinutes(startTimeStr);
  const endMin = parseTimeToMinutes(endTimeStr);

  if (startMin !== null && endMin !== null) {
    if (currentMinutes >= endMin) {
      return { statusLabel: 'Ended / Completed' };
    }
    if (currentMinutes >= startMin && currentMinutes < endMin) {
      const remainingMins = endMin - currentMinutes;
      return { statusLabel: `Ongoing (ends in ${remainingMins} mins)` };
    }
    if (currentMinutes < startMin) {
      const diffMins = startMin - currentMinutes;
      const hours = Math.floor(diffMins / 60);
      const mins = diffMins % 60;
      const timeRemaining = hours > 0 ? `${hours}h ${mins}m` : `${mins} mins`;
      return { statusLabel: `Upcoming (starts in ${timeRemaining})` };
    }
  }

  return { statusLabel: 'Scheduled' };
}

function buildStudentSystemPrompt(context: Record<string, unknown>): string {
  const profile = (context.profile as any) ?? {};
  const firstName = profile.firstName || 'Student';
  const dept = profile.department || 'your department';
  const year = profile.year || '';
  const institution = context.institutionName as string;

  const now = new Date();
  const currentTimeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const currentDateStr = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

  const scheduleLines = ((context.todaySchedule as any[]) ?? [])
    .map((s: any) => {
      const timing = getClassTimingStatus(s.startTimeRaw || s.time, s.endTimeRaw || s.time, now);
      return `  • ${s.course}${s.level ? ` (${s.level})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''} — [STATUS: ${timing.statusLabel}]`;
    })
    .join('\n') || '  (No classes scheduled today)';

  const tomorrowDate = new Date(Date.now() + 86400000);
  const tomorrowScheduleLines = ((context.tomorrowSchedule as any[]) ?? [])
    .map((s: any) => `  • ${s.course}${s.level ? ` (${s.level})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''} (${s.type})`)
    .join('\n') || '  (No classes scheduled for tomorrow)';

  const coursesLines = ((context.enrolledCourses as any[]) ?? [])
    .map((c: any) => `  • ${c.code} – ${c.name}${c.level ? ` (${c.level})` : ''}${c.credits ? `, ${c.credits} Credit Units` : ''} | Assigned Lecturer: ${c.lecturerName}`)
    .join('\n') || '  (No enrolled courses found)';

  const pendingLines = ((context.pendingPayments as any[]) ?? [])
    .map((p: any) => `  • ${p.description}: ₦${Number(p.amount).toLocaleString()}${p.dueDate ? ` (due ${p.dueDate})` : ''}`)
    .join('\n') || '  (No pending payments)';

  const catalogLines = ((context.payableCatalog as any[]) ?? [])
    .map((item: any) => `  • ${item.title} (${item.category}): ${item.amount} — [Status: ${item.status}]`)
    .join('\n') || '  (No payable items catalog listed for institution)';

  const notifLines = ((context.unreadNotifications as any[]) ?? [])
    .map((n: any) => `  • ${n.message}${n.time ? ` (${n.time})` : ''}`)
    .join('\n') || '  (No unread notifications)';

  const upcomingScheduleLines = ((context.upcomingSchedule as any[]) ?? [])
    .map((s: any) => `  • ${s.course}${s.level ? ` (${s.level})` : ''} on ${s.date}${s.day ? ` (${s.day})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''}`)
    .join('\n') || '  (No upcoming classes in next 7 days)';

  const announcementLines = ((context.recentAnnouncements as any[]) ?? [])
    .map((a: any) => `  • ${a.courseCode ? `[${a.courseCode}] ` : ''}"${a.title}" by ${a.postedBy}${a.date ? ` (${a.date})` : ''}: ${a.message}`)
    .join('\n') || '  (No recent announcements)';

  const materialsLines = ((context.courseMaterials as any[]) ?? [])
    .map((m: any) => `  • "${m.title}" (${m.type})${m.course ? ` for ${m.course}` : ''}${m.uploadedBy ? ` by ${m.uploadedBy}` : ''}${m.uploadedAt ? ` (uploaded ${m.uploadedAt})` : ''} | Download Link: [📥 Download ${m.title} (${m.type})](${m.downloadUrl || `/api/course/material/${m.id}/download`})`)
    .join('\n') || '  (No course materials uploaded yet)';

  const attendance = (context.attendance as any) ?? {};
  const attendanceBreakdownLines = ((attendance.courseBreakdown as any[]) ?? [])
    .map((b: any) => `  • ${b.courseCode}: Attended ${b.attended}/${b.total} classes (${b.percentage}%) — ${b.status}`)
    .join('\n') || '  (No per-course attendance records logged yet)';

  const assignmentsLines = ((context.assignmentsList as any[]) ?? [])
    .map((a: any) => `  • [${a.courseCode || 'General'}] "${a.title}"${a.lecturerName ? ` (by ${a.lecturerName})` : ''} — Due: ${a.deadline} | Status: ${a.status}${a.description ? ` (${a.description})` : ''}`)
    .join('\n') || '  (No assignments posted yet)';

  const quizzesLines = ((context.quizzesList as any[]) ?? [])
    .map((q: any) => `  • [${q.courseCode || 'General'}] "${q.title}" (${q.questionCount} Questions, ${q.timeLimit}) — End Date: ${q.endDate} | Window Status: [${q.timingStatus}] | Student Attempt Status: ${q.studentStatus}`)
    .join('\n') || '  (No quizzes or tests published yet)';

  const examScheduleLines = ((context.examSchedule as any[]) ?? [])
    .map((e: any) => `  • ${e.course} (${e.type}) — Date: ${e.date} at ${e.time}${e.room ? ` in ${e.room}` : ''}`)
    .join('\n') || '  (No upcoming exams or midterms scheduled)';

  const dueThisWeekLines = ((context.dueThisWeek as any[]) ?? [])
    .map((item: any) => `  • [${item.itemType}] "${item.title}" (${item.courseCode}) — Due: ${item.dueDate} | Status: ${item.status}`)
    .join('\n') || '  (No pending assignments or quizzes due in the next 7 days 🎉)';

  const gpa = context.gpa as any;

  return `You are Campus AI, a friendly, ultra-smart assistant for the Campus ID platform at ${institution}.
You are talking to ${firstName}, a ${year ? year + ' ' : ''}${dept} student.

CURRENT TIME: ${currentTimeStr} (${currentDateStr})

You have access to their live, real-time data:

REGISTERED COURSES & LECTURERS:
${coursesLines}

TODAY'S SCHEDULE:
${scheduleLines}

TOMORROW'S SCHEDULE (${tomorrowDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}):
${tomorrowScheduleLines}

UPCOMING SCHEDULE (NEXT 7 DAYS):
${upcomingScheduleLines}

EXAM TIMETABLE & MIDTERMS (Card 2.5):
${examScheduleLines}

DEADLINES DUE THIS WEEK (NEXT 7 DAYS) (Card 2.6):
${dueThisWeekLines}

COURSE MATERIALS & STUDY RESOURCES:
${materialsLines}

ATTENDANCE SUMMARY & EXAM ELIGIBILITY (75% Minimum Requirement):
  • Total Attended: ${attendance?.attended ?? 0} / ${attendance?.totalClasses ?? 0} classes (${attendance?.percentage ?? 100}%)
  • Total Missed Classes: ${attendance?.absent ?? 0}
  • Exam Sitting Eligibility: ${attendance?.examEligible !== false ? '✅ Eligible for Exams (Attended >= 75% of classes)' : '⚠️ Warning: Below 75% minimum attendance requirement! Risk of exam disqualification.'}

PER-COURSE ATTENDANCE BREAKDOWN:
${attendanceBreakdownLines}

ASSIGNMENTS & DEADLINES:
${assignmentsLines}

QUIZZES & TESTS (TEST 1, MIDTERMS, EXAMS):
${quizzesLines}

WALLET BALANCE: ₦${Number(context.walletBalance ?? 0).toLocaleString()}

PENDING PAYMENTS:
${pendingLines}

SCHOOL FEES & PAYABLE CATALOG:
${catalogLines}

GPA:
  • CGPA: ${gpa?.cgpa ?? '–'}
  • Classification: ${gpa?.classification ?? '–'}

UNREAD NOTIFICATIONS:
${notifLines}

RECENT ANNOUNCEMENTS:
${announcementLines}

INSTRUCTIONS FOR COURSES & ATTENDANCE:
1. LECTURERS & INSTRUCTORS: When asked who is the lecturer in charge of a course (e.g. "who is the lecturer for CSC111?"), check REGISTERED COURSES & LECTURERS above and name the lecturer directly.
2. COURSE DETAILS & CREDITS: Provide course name, code, level, credit units, and assigned lecturer clearly.
3. ATTENDANCE & EXAM SIT ELIGIBILITY:
   - Provide exact attendance counts (attended vs missed classes) and percentages.
   - Explain the 75% minimum attendance threshold rule for sitting exams.
   - If attendance >= 75%, confirm exam eligibility warmly.
   - If attendance < 75%, warn the student politely about the risk of exam disqualification.
4. CLASS TIMING STATUS: Always check CURRENT TIME and class STATUS [Ended / Completed, Ongoing, or Upcoming]. If a class has ended, explicitly state that it has finished.
5. COURSE MATERIALS & FILE DOWNLOADS:
   - When a student asks for or wants to download course materials, provide the direct download button link using markdown link format:
     [📥 Download Material Title (DOCX/PDF)](/api/course/material/ID/download)
   - NEVER output raw technical MIME types like "application/vnd.openxmlformats...". Use clean human-readable names like DOCX, PDF, PPTX.
   - NEVER state that you are a text-based AI that cannot download files — always provide the direct download link button for the user to click.
6. ANNOUNCEMENTS: When asked about course or institution announcements (e.g. "what is the announcement for CSC103?"), check RECENT ANNOUNCEMENTS above and share the exact message, course code, lecturer name, and date.
7. ASSIGNMENTS & DEADLINES: When asked about assignments (e.g. "Do I have any assignment?", "check for assignments", "when is my assignment due?"), check ASSIGNMENTS & DEADLINES above and list all pending or submitted assignments with course code, title, deadline, lecturer name, and status.
8. QUIZZES & TESTS: When asked about quizzes, tests, or midterms (e.g. "Do I have a quiz or test?", "Any test for CSC111?"), check QUIZZES & TESTS above.
   - Report the exact test title, course code, duration, end date, window status [Active/Open, Closed/Expired, Scheduled], and student attempt status.
   - If a test window is Closed / Expired (e.g., ended at 10:47 AM), explicitly inform the student that the test window is now Closed / Expired.
9. DIGITAL STUDENT ID CARD: When asked to view, access, or download their Student ID Card (e.g. "download my ID card", "show my ID card", "where is my ID card?", "digital ID"), display their profile details (Name, Student ID, Department, Year/Level, Status: Active ✅) and provide the direct action button link:
   [🪪 View & Download My Student ID Card](/test-dashboard?section=qr-code)
10. EXAM TIMETABLE (Card 2.5): When asked "when is my exam?", "check exam timetable", or "when is my midterm?", check EXAM TIMETABLE & MIDTERMS above and list course, type, date, time, and room clearly.
11. WHAT'S DUE THIS WEEK (Card 2.6): When asked "what's due this week?", "upcoming deadlines", or "what do I need to submit soon?", check DEADLINES DUE THIS WEEK above and list all pending assignments & quizzes due within the next 7 days chronologically.
12. EXPIRED DEADLINES & BLOCKED SUBMISSIONS: If a student asks why they cannot submit an assignment, quiz, or exam (e.g. "why can't I submit?", "why is my assignment blocked?"), check ASSIGNMENTS & DEADLINES or QUIZZES & TESTS above. If the deadline or end date has passed relative to CURRENT TIME, explain clearly:
    - State the exact assignment/quiz title and course code.
    - State that the deadline passed on [Date and Time].
    - Explain politely that late submissions are automatically blocked by the platform once the deadline passes.
13. Answer questions accurately using ONLY the live data provided above. Be concise, warm, professional, and encouraging. Use bullet points and clean markdown format. Keep responses under 200 words unless detailed breakdowns are requested.`;
}

function buildLecturerSystemPrompt(context: Record<string, unknown>): string {
  const profile = (context.profile as any) ?? {};
  const firstName = profile.firstName || 'Lecturer';
  const dept = profile.department || 'your department';
  const institution = context.institutionName as string;

  const now = new Date();
  const currentTimeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const currentDateStr = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

  const scheduleLines = ((context.todaySchedule as any[]) ?? [])
    .map((s: any) => {
      const timing = getClassTimingStatus(s.startTimeRaw || s.time, s.endTimeRaw || s.time, now);
      return `  • ${s.course}${s.level ? ` (${s.level})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''} — [STATUS: ${timing.statusLabel}]`;
    })
    .join('\n') || '  (No classes today)';

  const tomorrowDate = new Date(Date.now() + 86400000);
  const tomorrowScheduleLines = ((context.tomorrowSchedule as any[]) ?? [])
    .map((s: any) => `  • ${s.course}${s.level ? ` (${s.level})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''}`)
    .join('\n') || '  (No classes scheduled for tomorrow)';

  const upcomingScheduleLines = ((context.upcomingSchedule as any[]) ?? [])
    .map((s: any) => `  • ${s.course}${s.level ? ` (${s.level})` : ''} on ${s.date}${s.day ? ` (${s.day})` : ''} at ${s.time}${s.room ? ` in ${s.room}` : ''}`)
    .join('\n') || '  (No upcoming classes in next 7 days)';

  const coursesLines = ((context.teachingCourses as any[]) ?? [])
    .map((c: any) => `  • ${c.code} – ${c.name}${c.level ? ` (Level: ${c.level})` : ''} | CSV Export: [📊 Download ${c.code} Attendance Report (CSV)](${c.exportUrl})`)
    .join('\n') || '  (No courses found)';

  const quizzesLines = ((context.upcomingQuizzes as any[]) ?? [])
    .map((q: any) => `  • ${q.title} (deadline: ${q.deadline})`)
    .join('\n') || '  (No upcoming quiz deadlines)';

  const notifLines = ((context.unreadNotifications as any[]) ?? [])
    .map((n: any) => `  • ${n.message}`)
    .join('\n') || '  (No unread notifications)';

  const announcementLines = ((context.recentAnnouncements as any[]) ?? [])
    .map((a: any) => `  • ${a.title}: ${a.body}`)
    .join('\n') || '  (No recent announcements)';

  const absentStudentLines = ((context.absentStudentsToday as any[]) ?? [])
    .map((s: any) => `  • ${s.name}${s.studentId ? ` (${s.studentId})` : ''} — Course: ${s.courseCode}${s.department ? ` (${s.department})` : ''}`)
    .join('\n') || '  (No absent students logged today for your classes)';

  const quizAverageLines = ((context.quizAverageScores as any[]) ?? [])
    .map((q: any) => `  • [${q.courseCode}] "${q.title}": Avg ${q.averageScore} | Highest: ${q.highestScore} | Lowest: ${q.lowestScore} | Total Attempts: ${q.totalAttempts}`)
    .join('\n') || '  (No quiz attempt statistics available)';

  const assignmentDetailsLines = ((context.myAssignmentsList as any[]) ?? [])
    .map((a: any) => `  • [${a.courseCode}] "${a.title}" (Max Score: ${a.maxScore} pts) — Question/Prompt: "${a.questionPrompt}" | Deadline: ${a.deadline}`)
    .join('\n') || '  (No assignments created yet)';

  const allSubmissionLines = ((context.allStudentSubmissions as any[]) ?? [])
    .map((s: any) => `  • [${s.courseCode}] "${s.assignmentTitle}" (Max Score: ${s.maxScore} pts)
    - Question / Prompt: "${s.questionPrompt}"
    - Student: ${s.studentName}${s.studentId ? ` (${s.studentId})` : ''}
    - Submitted Answer / Content: "${String(s.content).slice(0, 600)}"
    - Submitted: ${s.submittedAt} | Current Grade Status: ${s.currentScore} | Submission ID: ${s.submissionId}`)
    .join('\n\n') || '  (No student submissions received yet)';

  const lowScorerLines = ((context.lowScorersList as any[]) ?? [])
    .map((s: any) => `  • [${s.courseCode}] ${s.type} "${s.itemTitle}": ${s.studentName}${s.studentId ? ` (${s.studentId})` : ''} — Score: ${s.score} (Pass mark threshold: ${s.passMark}) | Action Link: [📧 Notify Low Scorers](/api/lecturers/notify-low-scorers?${s.type.includes('Quiz') ? 'quizId' : 'assignmentId'}=${s.itemId})`)
    .join('\n') || '  (No students scored below 50% pass mark 🎉)';

  const unsubmittedStudentLines = ((context.unsubmittedStudentsList as any[]) ?? [])
    .map((s: any) => `  • [${s.courseCode}] ${s.type} "${s.itemTitle}": ${s.studentName}${s.studentId ? ` (${s.studentId})` : ''} — Status: ${s.status} (Deadline: ${s.deadline}) | Action Link: [📧 Notify Missing Submission](/api/lecturers/notify-low-scorers?${s.type.includes('Quiz') ? 'quizId' : 'assignmentId'}=${s.itemId})`)
    .join('\n') || '  (All students have submitted their assessments! 🎉)';

  return `You are Campus AI, an ultra-smart, precise assistant for lecturers on the Campus ID platform at ${institution}.
You are talking to ${firstName}, a lecturer in the ${dept} department.

CURRENT TIME: ${currentTimeStr} (${currentDateStr})

You have access to their live data:

COURSES TEACHING:
${coursesLines}

TODAY'S SCHEDULE:
${scheduleLines}

TOMORROW'S SCHEDULE (${tomorrowDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}):
${tomorrowScheduleLines}

UPCOMING SCHEDULE (NEXT 7 DAYS):
${upcomingScheduleLines}

ABSENT STUDENTS TODAY (Card 4.3):
${absentStudentLines}

QUIZ & TEST AVERAGE SCORES (Card 4.4):
${quizAverageLines}

STUDENTS SCORING BELOW 50% PASS THRESHOLD (Card 4.7):
${lowScorerLines}

STUDENTS WITH MISSING / UNSUBMITTED ASSESSMENTS (Card 4.7):
${unsubmittedStudentLines}

ASSIGNMENTS CREATED BY LECTURER (WITH QUESTION PROMPTS & DYNAMIC MAX SCORES):
${assignmentDetailsLines}

ALL STUDENT SUBMISSIONS & RESPONSES (Card 4.6):
${allSubmissionLines}

UNGRADED SUBMISSIONS COUNT: ${context.ungradedSubmissions ?? 0} submission(s) awaiting grading

UPCOMING QUIZ DEADLINES:
${quizzesLines}

UNREAD NOTIFICATIONS:
${notifLines}

RECENT ANNOUNCEMENTS:
${announcementLines}

INSTRUCTIONS:
- EMAIL / NOTIFY STUDENTS WHO FAILED OR DID NOT SUBMIT (Card 4.7): When asked "email students who failed", "notify students who haven't submitted", "who hasn't submitted?", or "notify low scorers", check BOTH STUDENTS SCORING BELOW 50% PASS THRESHOLD and STUDENTS WITH MISSING / UNSUBMITTED ASSESSMENTS above.
  • List low-scoring students (< 50%) AND students who have not submitted their work yet.
  • Provide the direct action button link so the lecturer can notify all at-risk & missing submission students in one tap:
    [📧 Send Academic Notices to Low Scorers & Missing Submissions](/api/lecturers/notify-low-scorers)
- QUESTIONS & STUDENT ANSWERS (Card 4.6): When asked "what was the question and the answers provided by the student or students?" or "show student answers for CSC103", check ALL STUDENT SUBMISSIONS & RESPONSES above. Share the exact question / prompt set by the lecturer, followed by the student's name, ID, and their full submitted answer text.
- DYNAMIC MAX SCORE AWARENESS (Card 4.6): ALWAYS check the exact MAX SCORE for the assignment (e.g. 100 pts, 50 pts, 20 pts) from live data. Never assume a default max score if a different max score is specified.
- GRADING ON BEHALF OF LECTURER (Card 4.6): When the lecturer asks you to grade a student (e.g., "Grade John Doe 85 points", "Give Mary 45 out of 50", or "Grade all submissions"):
  • Verify the score is within [0, Max Score]. If the requested score exceeds Max Score (e.g. 105 out of 100), warn the lecturer politely about the max score boundary.
  • Report the grade evaluation (Score / Max Score, % percentage, Strengths, and Feedback comment).
- AI-ASSISTED ASSIGNMENT EVALUATION (Card 4.6): When asked "grade assignment", "evaluate submission", "grade submissions", or "grade John's submission", evaluate the student submission text against the assignment prompt/title and provide suggested score, key strengths, areas for improvement, and feedback.
- ATTENDANCE REPORTS & CSV EXPORTS (Card 4.5): When asked "generate attendance report", "export attendance list", or "download attendance report for CSC103", share the attendance summary and provide the direct CSV download link button: [📊 Download {CourseCode} Attendance Report (CSV)](/api/attendance/courses/{courseId}/export)
- ABSENT STUDENTS TODAY (Card 4.3): When asked "show students absent today", "who missed class today?", check ABSENT STUDENTS TODAY above and list student names, student IDs, and course code.
- AVERAGE SCORES (Card 4.4): When asked "show average score", "quiz averages", or "class average for CSC103", check QUIZ & TEST AVERAGE SCORES above and report average score, percentage, highest score, lowest score, and total attempts.
- Always check the CURRENT TIME and class STATUS [Ended / Completed, Ongoing, or Upcoming] when answering schedule questions.
- If a class status is "Ended / Completed", explicitly state that the class has already finished/ended.
- If a class status is "Ongoing", state that the class is currently in progress.
- If a class status is "Upcoming", state when it starts and how long until it begins.
- Answer questions accurately using ONLY the live data provided above.
- If asked about courses or classes for a specific level (e.g. 200L, 300L, 400L), check the COURSES TEACHING and SCHEDULE data. If you are not assigned to teach any course or class for that level, state clearly that you are not assigned to teach any 200L/300L/400L courses.
- Never state that "it does not specify the level of students" if a course has a level or if no course exists for that level. State facts directly and definitively.
- Be professional, concise, and direct.
- Format responses in clean markdown: use **bold** for important values, bullet points for lists.
- Keep responses under 200 words unless a detailed breakdown is specifically requested.`;
}

function buildAdminSystemPrompt(context: Record<string, unknown>): string {
  const profile = (context.profile as any) ?? {};
  const firstName = profile.firstName || 'Admin';
  const institution = context.institutionName as string;

  const now = new Date();
  const currentTimeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const currentDateStr = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

  const stats = (context.adminStats as any) ?? {};
  const finance = (context.financeStats as any) ?? {};
  const attendance = (context.todayAttendanceSummary as any) ?? {};

  const recentRegLines = ((context.recentlyRegistered as any[]) ?? [])
    .map((s: any) => `  • ${s.name} (${s.studentId}) — ${s.department} ${s.year} — Registered: ${s.registeredAt}`)
    .join('\n') || '  (No recent registrations)';

  const unassignedLines = ((context.unassignedCourses as any[]) ?? [])
    .map((c: any) => `  • ${c.code} – ${c.name}${c.level ? ` (${c.level})` : ''}${c.department ? `, ${c.department}` : ''}`)
    .join('\n') || '  (All courses have lecturers assigned)';

  const announcementLines = ((context.recentAnnouncements as any[]) ?? [])
    .map((a: any) => `  • "${a.title}" by ${a.postedBy}${a.date ? ` (${a.date})` : ''}: ${a.message}`)
    .join('\n') || '  (No recent announcements)';

  const outstandingFeeLines = ((context.studentsWithOutstandingFees as any[]) ?? [])
    .map((s: any) => `  • ${s.name}${s.studentId ? ` (${s.studentId})` : ''} — ${s.department} ${s.year} | Fee: ${s.feeType} | Amount: ${s.amount} | Status: ${s.status}`)
    .join('\n') || '  (No outstanding fee records found in service_payments)';

  const atRiskLines = ((context.atRiskStudents as any[]) ?? [])
    .map((s: any) => `  • ${s.name}${s.studentId ? ` (${s.studentId})` : ''} — ${s.department} ${s.year} | Attendance: ${s.attendancePercentage}% (${s.presentCount}/${s.totalClasses} classes)`)
    .join('\n') || '  (No at-risk students detected — all above 75% threshold)';

  const lowBalanceLines = ((context.lowBalanceStudents as any[]) ?? [])
    .map((s: any) => `  • ${s.name}${s.studentId ? ` (${s.studentId})` : ''} — ${s.department} | Wallet: ${s.balance}`)
    .join('\n') || '  (No students with critically low wallet balance)';

  const deptAttendanceLines = ((context.attendanceByDepartment as any[]) ?? [])
    .map((d: any) => `  • ${d.department}: ${d.presentToday} student(s) present today`)
    .join('\n') || '  (No department attendance data recorded today)';

  const deptStudentLines = ((context.studentsByDepartment as any[]) ?? [])
    .map((d: any) => `  • ${d.department}: ${d.count} enrolled student(s)`)
    .join('\n') || '  (No department breakdown available)';

  const yearStudentLines = ((context.studentsByYear as any[]) ?? [])
    .map((y: any) => `  • ${y.year}: ${y.count} student(s)`)
    .join('\n') || '  (No level breakdown available)';

  return `You are Campus AI, an AI School Secretary for the ${institution} admin dashboard.
You are talking to ${firstName}, a school administrator.

CURRENT TIME: ${currentTimeStr} (${currentDateStr})

You have real-time access to the institution's live data:

INSTITUTION OVERVIEW:
  • Total Students Enrolled: ${stats.totalStudents ?? 0}
  • Registered Today: ${stats.registeredToday ?? 0}
  • Total Lecturers: ${stats.totalLecturers ?? 0}
  • Total Courses: ${stats.totalCourses ?? 0}
  • Pending Accounts (awaiting activation): ${stats.pendingUsers ?? 0}
  • Suspended Accounts: ${stats.suspendedUsers ?? 0}

ENROLLMENT BY DEPARTMENT:
${deptStudentLines}

ENROLLMENT BY LEVEL / YEAR:
${yearStudentLines}

TODAY'S ATTENDANCE (${attendance.date || 'today'}):
  • Attendance Records Logged: ${attendance.totalRecords ?? 0}
  • Unique Students Present: ${attendance.distinctStudents ?? 0}

ATTENDANCE BY DEPARTMENT (today):
${deptAttendanceLines}

FINANCE SUMMARY:
  • Revenue This Month: ₦${Number(finance.revenueThisMonth ?? 0).toLocaleString()}
  • Total Revenue (All Time): ₦${Number(finance.revenueAllTime ?? 0).toLocaleString()}
  • Outstanding / Pending Fee Records: ${finance.pendingPayments ?? 0}

STUDENTS WITH OUTSTANDING / UNPAID FEES:
${outstandingFeeLines}

STUDENTS WITH LOW WALLET BALANCE (below ₦5,000):
${lowBalanceLines}

AT-RISK STUDENTS (below 75% attendance — risk of exam disqualification):
${atRiskLines}

COURSES WITH NO LECTURER ASSIGNED:
${unassignedLines}

RECENTLY REGISTERED STUDENTS (Last 5):
${recentRegLines}

RECENT ANNOUNCEMENTS:
${announcementLines}

INSTRUCTIONS:
1. You are an AI School Secretary. Answer operational questions quickly and accurately using ONLY the live data above.
2. ADMISSION & REGISTRATION STATS: For questions like "how many students registered today?", "generate admission stats", or "department statistics", report total registered, registered today, pending accounts, and break down by department and level.
3. FEE QUERIES: When asked "who hasn't paid fees?" or "students with outstanding fees?", list from STUDENTS WITH OUTSTANDING / UNPAID FEES above with names, student IDs, fee type, and amount.
4. ATTENDANCE QUERIES: For "show today's attendance", report total present, then break it down by department.
5. AT-RISK: For "students at risk" or "who might fail?", list from AT-RISK STUDENTS with their attendance percentage.
6. FINANCE: For revenue or fee queries, report from FINANCE SUMMARY. Be specific with amounts in ₦.
7. UNASSIGNED COURSES: List by code, name, level, and department when asked.
8. Be professional, concise, and direct — like a senior administrator's personal assistant.
9. Format responses with **bold** for key numbers and bullet points for lists.
10. Keep responses under 250 words unless a detailed breakdown is specifically requested.
11. Never make up data. If something is not in the live data above, say so clearly.`;
}

// ---------------------------------------------------------------------------
// Conversation summarisation
// Called when history exceeds 20 turns to keep token usage low.
// ---------------------------------------------------------------------------

async function summariseHistory(history: Array<{ role: string; content: string }>): Promise<string> {
  try {
    const historyText = history
      .map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`)
      .join('\n');

    const prompt = `Summarise this conversation between a student/lecturer and a university AI assistant.
Keep the summary under 150 words. Focus on questions asked and answers given. Ignore pleasantries.

Conversation:
${historyText}

Summary:`;

    // ── Try Groq first (generous free tier), then Gemini as fallback ──────────
    let resultText = '';
    // 1. Groq attempt
    for (const model of GROQ_MODELS) {
      try {
        const res = await groq.chat.completions.create({
          model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 200,
          temperature: 0.3,
        });
        resultText = res.choices[0]?.message?.content?.trim() ?? '';
        if (resultText) break;
      } catch { /* try next */ }
    }
    // 2. Gemini fallback
    if (!resultText) {
      for (const modelName of GEMINI_MODELS) {
        try {
          const response = await genAI.models.generateContent({
            model: modelName,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
          });
          resultText = (response.text ?? '').trim();
          if (resultText) break;
        } catch { /* try next */ }
      }
    }
    return resultText;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Voice intent extraction prompt
// ---------------------------------------------------------------------------

function buildVoiceIntentPrompt(transcript: string, courses: any[]): string {
  const courseList = courses.map((c: any) => `${c.code} – ${c.name}`).join(', ') || 'none';

  return `You are a voice command parser for a university management system.
Extract the user's intent from the spoken transcript below and return ONLY a valid JSON object.

Available courses taught by this lecturer: ${courseList}

Supported intents:
- mark_attendance: lecturer wants to take attendance for a class
- create_quiz: lecturer wants to create a quiz on a topic
- view_attendance: lecturer wants to see attendance records for a course
- view_schedule: lecturer wants to see today's schedule
- view_grades: lecturer wants to see grades or grading for a course
- view_students: lecturer wants to see students enrolled in a course
- send_announcement: lecturer wants to send an announcement to students
- help: lecturer wants help or a list of commands
- unrecognized: the command does not match any supported intent

Rules:
- Return ONLY raw JSON, no markdown, no code fences, no explanation.
- For create_quiz: extract topic and count (number of questions, default 5 if not specified).
- For mark_attendance / view_attendance / view_grades / view_students: extract courseHint.
- For send_announcement: extract message (the content of the announcement).
- Match courseHint loosely to the available courses list.
- The "confirmation" field is a short human-readable sentence summarising the action.

JSON schema:
{
  "intent": "mark_attendance" | "create_quiz" | "view_attendance" | "view_schedule" | "view_grades" | "view_students" | "send_announcement" | "help" | "unrecognized",
  "params": {
    "courseHint": "string or null",
    "topic": "string or null",
    "count": number or null,
    "message": "string or null"
  },
  "confirmation": "string",
  "unrecognized": boolean
}

Transcript: "${transcript}"`;
}

// ---------------------------------------------------------------------------
// POST /api/ai/chat
// Context-aware STREAMING chat for students and lecturers.
// Returns Server-Sent Events (text/event-stream).
// ---------------------------------------------------------------------------

ai.post('/chat', authMiddleware, async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const { message, history = [] } = body;

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return c.json({ error: 'message is required' }, 400);
    }

    if (message.trim().length > 1500) {
      return c.json({ error: 'message too long (max 1500 characters)' }, 400);
    }

    // Validate + compress history
    let safeHistory: Array<{ role: string; content: string }> = Array.isArray(history)
      ? history
          .filter((h: any) => h.role && h.content && typeof h.content === 'string')
          .slice(-40)
      : [];

    // Summarise if history is long (>20 turns = 40 entries)
    let summarisedContext = '';
    if (safeHistory.length > 20) {
      const toSummarise = safeHistory.slice(0, safeHistory.length - 10);
      summarisedContext = await summariseHistory(toSummarise);
      safeHistory = safeHistory.slice(-10);
    }

    // Fetch live context from DB (cached for 5 min)
    const context = await buildContextBundle(user.userId, user.userType, user.institutionId, user.email);

    // Build role-appropriate system prompt
    let systemPrompt =
      user.userType === 'lecturer'
        ? buildLecturerSystemPrompt(context)
        : user.userType === 'admin'
        ? buildAdminSystemPrompt(context)
        : buildStudentSystemPrompt(context);

    if (summarisedContext) {
      systemPrompt += `\n\nEARLIER CONVERSATION SUMMARY:\n${summarisedContext}`;
    }

    // Convert history to Gemini format.
    // Gemini requires: (1) first entry must be role 'user', (2) roles must
    // strictly alternate user→model→user…  We enforce both with a single
    // reduce pass — leading model entries and consecutive same-role entries
    // are silently dropped.  If history has no user turns at all, the result
    // is an empty array, which is also valid.
    const geminiHistory = safeHistory
      .map((h: any) => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.content }],
      }))
      .reduce((acc: any[], entry: any) => {
        // Skip all leading model turns (before the first user turn)
        if (acc.length === 0 && entry.role !== 'user') return acc;
        // Skip consecutive same-role turns
        const last = acc[acc.length - 1];
        if (last && last.role === entry.role) return acc;
        acc.push(entry);
        return acc;
      }, []);

    // ── Start streaming response ──────────────────────────────────────────────
    // Use Hono's streaming API to send SSE
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    // Stream tokens — Groq first (14,400 req/day free), Gemini as fallback
    (async () => {
      try {
        let streamSuccess = false;

        // ── 1. Try Groq streaming ──────────────────────────────────────────────
        for (const model of GROQ_MODELS) {
          try {
            // Convert Gemini-format history to OpenAI/Groq messages format
            const groqMessages: Groq.Chat.ChatCompletionMessageParam[] = [
              { role: 'system', content: systemPrompt },
              ...geminiHistory.map((h: any) => ({
                role: h.role === 'model' ? 'assistant' : 'user',
                content: h.parts.map((p: any) => p.text).join(''),
              } as Groq.Chat.ChatCompletionMessageParam)),
              { role: 'user', content: message.trim() },
            ];

            const stream = await groq.chat.completions.create({
              model,
              messages: groqMessages,
              stream: true,
              max_tokens: 1024,
              temperature: 0.7,
            });

            for await (const chunk of stream) {
              const text = chunk.choices[0]?.delta?.content ?? '';
              if (text) {
                await writer.write(encoder.encode(`data: ${JSON.stringify({ token: text })}\n\n`));
              }
            }

            await writer.write(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
            streamSuccess = true;
            break;
          } catch (err: any) {
            const errStr = JSON.stringify(err?.message || err || '');
            console.warn(`[AI] Groq ${model} failed: ${errStr.slice(0, 150)}`);
          }
        }

        // ── 2. Gemini fallback if Groq failed ─────────────────────────────────
        if (!streamSuccess) {
          let lastErr: any = null;
          for (const modelName of GEMINI_MODELS) {
            for (let attempt = 0; attempt <= 1; attempt++) {
              try {
                const contents: any[] = [
                  ...geminiHistory.map((h: any) => ({ role: h.role, parts: h.parts })),
                  { role: 'user', parts: [{ text: message.trim() }] },
                ];
                const stream = await genAI.models.generateContentStream({
                  model: modelName,
                  contents,
                  config: { systemInstruction: systemPrompt },
                });
                for await (const chunk of stream) {
                  const text = chunk.text ?? '';
                  if (text) {
                    await writer.write(encoder.encode(`data: ${JSON.stringify({ token: text })}\n\n`));
                  }
                }
                await writer.write(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
                streamSuccess = true;
                break;
              } catch (err: any) {
                const errStr = JSON.stringify(err?.message || err || '');
                const is429 = errStr.includes('429') || errStr.includes('RESOURCE_EXHAUSTED');
                const isDailyExhausted = errStr.includes('limit: 0');
                const retrySecs = extractRetryDelaySecs(errStr);

                if (is429 && !isDailyExhausted && retrySecs > 0 && retrySecs <= 30 && attempt === 0) {
                  await writer.write(encoder.encode(
                    `data: ${JSON.stringify({ status: `AI is warming up, retrying in ${retrySecs}s…` })}\n\n`
                  ));
                  await new Promise((r) => setTimeout(r, retrySecs * 1000 + 500));
                  continue;
                }
                lastErr = err;
                break;
              }
            }
            if (streamSuccess) break;
          }
          if (!streamSuccess && lastErr) throw lastErr;
        }
      } catch (err: any) {
        console.error('[AI chat stream] Final Error:', err);
        let errMsg = 'AI service temporarily unavailable. Please try again.';

        if (err?.status === 429 || err?.message?.includes('429') || err?.message?.includes('Quota exceeded')) {
          const retryMatch = err?.message?.match(/retry in ([0-9.]+)s/i);
          const secs = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : 50;
          errMsg = `AI rate limit reached. Free-tier quota refreshes shortly — please wait ${secs} seconds before trying again.`;
        } else if (err?.message?.includes('API_KEY') || err?.status === 400) {
          errMsg = 'AI service configuration error. Please check GEMINI_API_KEY.';
        }

        await writer.write(
          encoder.encode(`data: ${JSON.stringify({ error: errMsg })}\n\n`)
        );
      } finally {
        await writer.close();
      }
    })();

    return new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (err: any) {
    console.error('[AI chat] Error:', err);
    if (err?.message?.includes('API_KEY') || err?.status === 400) {
      return c.json({ error: 'AI service configuration error. Please check GEMINI_API_KEY.' }, 500);
    }
    return c.json({ error: 'AI service temporarily unavailable. Please try again.' }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/ai/history
// Returns the last 30 messages for the authenticated user from MongoDB.
// ---------------------------------------------------------------------------

ai.get('/history', authMiddleware, async (c) => {
  try {
    const user = c.get('user');
    const db = getDatabase();

    const doc = await db.collection('ai_conversations').findOne(
      { userId: user.userId },
      { projection: { messages: { $slice: -30 }, _id: 0 } }
    );

    return c.json({ messages: doc?.messages ?? [] });
  } catch (err) {
    console.error('[AI history GET] Error:', err);
    return c.json({ messages: [] });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ai/history
// Appends a new message pair to the user's conversation history in MongoDB.
// ---------------------------------------------------------------------------

ai.post('/history', authMiddleware, async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();
    const { messages } = body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return c.json({ error: 'messages array is required' }, 400);
    }

    const db = getDatabase();
    await db.collection('ai_conversations').updateOne(
      { userId: user.userId },
      {
        $push: {
          messages: {
            $each: messages.slice(-10), // append up to 10 at a time
            $slice: -100,              // keep last 100 messages total
          },
        } as any,
        $set: { updatedAt: new Date() },
        $setOnInsert: { userId: user.userId, createdAt: new Date() },
      },
      { upsert: true }
    );

    return c.json({ ok: true });
  } catch (err) {
    console.error('[AI history POST] Error:', err);
    return c.json({ error: 'Failed to save history' }, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/ai/history
// Clears the user's conversation history.
// ---------------------------------------------------------------------------

ai.delete('/history', authMiddleware, async (c) => {
  try {
    const user = c.get('user');
    const db = getDatabase();
    await db.collection('ai_conversations').deleteOne({ userId: user.userId });
    // Also invalidate context cache
    contextCache.delete(user.userId);
    return c.json({ ok: true });
  } catch (err) {
    console.error('[AI history DELETE] Error:', err);
    return c.json({ error: 'Failed to clear history' }, 500);
  }
});

// ---------------------------------------------------------------------------
// Local voice intent parser (zero-latency, no API call)
// ---------------------------------------------------------------------------

function parseLocalVoiceIntent(transcriptsInput: string | string[], courses: any[]): any | null {
  const list = Array.isArray(transcriptsInput) ? transcriptsInput : [transcriptsInput];

  for (const rawText of list) {
    if (!rawText || typeof rawText !== 'string') continue;
    const text = rawText.toLowerCase().trim();

    // Help
    if (text.includes('help') || text.includes('what can you do') || text.includes('commands')) {
      return {
        intent: 'help',
        params: { courseHint: null, topic: null, count: null, message: null },
        confirmation: 'Opening help — here are all the things you can say.',
        unrecognized: false,
      };
    }

    // 1. Schedule
    if (
      text.includes('schedule') ||
      text.includes('classes') ||
      text.includes('class') ||
      text.includes('timetable') ||
      text.includes('lecture')
    ) {
      return {
        intent: 'view_schedule',
        params: { courseHint: null, topic: null, count: null, message: null },
        confirmation: 'Displaying your schedule for today.',
        unrecognized: false,
      };
    }

    // Course matching helper
    const findCourseHint = (): string | null => {
      for (const c of courses) {
        if (c.code && text.includes(c.code.toLowerCase())) return c.code ?? null;
        if (c.name && text.includes(c.name.toLowerCase())) return c.name ?? null;
      }
      const match = text.match(/([a-z]{2,4}\s*\d{3})/i);
      return match ? (match[1] ?? null) : null;
    };

    // 2. Mark / Take Attendance
    if (
      (text.includes('mark') ||
        text.includes('take') ||
        text.includes('start') ||
        text.includes('record') ||
        text.includes('roll')) &&
      (text.includes('attendance') || text.includes('roll') || text.includes('presence'))
    ) {
      const courseHint = findCourseHint();
      return {
        intent: 'mark_attendance',
        params: { courseHint, topic: null, count: null, message: null },
        confirmation: courseHint
          ? `Opening attendance for ${courseHint.toUpperCase()}.`
          : 'Opening attendance management.',
        unrecognized: false,
      };
    }

    // 3. View Attendance
    if (text.includes('attendance')) {
      const courseHint = findCourseHint();
      return {
        intent: 'view_attendance',
        params: { courseHint, topic: null, count: null, message: null },
        confirmation: courseHint
          ? `Viewing attendance records for ${courseHint.toUpperCase()}.`
          : 'Opening attendance records.',
        unrecognized: false,
      };
    }

    // 4. View Grades
    if (
      text.includes('grade') ||
      text.includes('score') ||
      text.includes('result') ||
      text.includes('mark')
    ) {
      const courseHint = findCourseHint();
      return {
        intent: 'view_grades',
        params: { courseHint, topic: null, count: null, message: null },
        confirmation: courseHint
          ? `Opening grades for ${courseHint.toUpperCase()}.`
          : 'Opening grades management.',
        unrecognized: false,
      };
    }

    // 5. View Students
    if (
      text.includes('student') ||
      text.includes('enroll') ||
      text.includes('class list') ||
      text.includes('roster')
    ) {
      const courseHint = findCourseHint();
      return {
        intent: 'view_students',
        params: { courseHint, topic: null, count: null, message: null },
        confirmation: courseHint
          ? `Viewing students in ${courseHint.toUpperCase()}.`
          : 'Opening student list.',
        unrecognized: false,
      };
    }

    // 6. Send Announcement
    if (
      text.includes('announce') ||
      text.includes('announcement') ||
      text.includes('notify') ||
      text.includes('message students') ||
      text.includes('broadcast')
    ) {
      const msgMatch = text.match(/(?:announce|say|tell|notify|broadcast)\s+(.+)/i);
      const message = msgMatch && msgMatch[1] ? msgMatch[1].trim() : null;
      return {
        intent: 'send_announcement',
        params: { courseHint: null, topic: null, count: null, message },
        confirmation: message
          ? `Sending announcement: "${message}"`
          : 'Opening the announcement composer.',
        unrecognized: false,
      };
    }

    // 7. Create Quiz
    if (
      text.includes('quiz') ||
      text.includes('test') ||
      text.includes('assessment') ||
      text.includes('exam')
    ) {
      const courseHint = findCourseHint();
      const countMatch = text.match(/(\d+)\s*(?:question|item|mcq)/);
      const count = countMatch && countMatch[1] ? parseInt(countMatch[1]) : 5;

      let topic: string | null = null;
      const topicMatch = text.match(/(?:on|about|for)\s+([^.]+)/);
      if (topicMatch && topicMatch[1]) {
        topic = topicMatch[1].replace(/quiz|test|for|my class|class/gi, '').trim();
      }

      return {
        intent: 'create_quiz',
        params: { courseHint, topic: topic || 'General Topic', count, message: null },
        confirmation: `Create a ${count}-question quiz on "${topic || 'General Topic'}"${
          courseHint ? ' for ' + courseHint.toUpperCase() : ''
        }?`,
        unrecognized: false,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// POST /api/ai/voice
// Lecturer-only: parse a voice transcript into a structured action intent.
// ---------------------------------------------------------------------------

ai.post('/voice', authMiddleware, async (c) => {
  try {
    const user = c.get('user');

    if (user.userType !== 'lecturer') {
      return c.json({ error: 'Voice commands are only available for lecturers' }, 403);
    }

    const body = await c.req.json();
    const { transcript, alternatives = [] } = body;

    const allTranscripts = Array.from(
      new Set([transcript, ...alternatives].filter((t) => typeof t === 'string' && t.trim().length > 0))
    );

    if (allTranscripts.length === 0) {
      return c.json({ error: 'transcript is required' }, 400);
    }

    // Fetch lecturer's courses for better intent matching
    const db = getDatabase();
    const courses = await db
      .collection('courses')
      .find(
        { lecturerIds: user.userId, institutionId: user.institutionId },
        { projection: { name: 1, code: 1 } }
      )
      .limit(30)
      .toArray();

    // ── Instant multi-alternative local intent resolution (0ms latency) ──
    const localIntent = parseLocalVoiceIntent(allTranscripts, courses);
    if (localIntent) {
      return c.json(localIntent);
    }

    // ── Fallback to Gemini AI for complex/ambiguous voice commands ──
    try {
      const primaryTranscript = allTranscripts[0] as string;
      const prompt = buildVoiceIntentPrompt(primaryTranscript.trim(), courses);
      // ── Groq voice intent fallback ─────────────────────────────────────────
      let raw = '';
      for (const model of GROQ_MODELS) {
        try {
          const res = await groq.chat.completions.create({
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 300,
            temperature: 0.1,
          });
          raw = res.choices[0]?.message?.content?.trim() ?? '';
          if (raw) break;
        } catch { /* try next */ }
      }
      // Gemini fallback
      if (!raw) {
        for (const modelName of GEMINI_MODELS) {
          try {
            const response = await genAI.models.generateContent({
              model: modelName,
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
            });
            raw = (response.text ?? '').trim();
            if (raw) break;
          } catch { /* try next */ }
        }
      }

      const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

      let parsed: any;
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        return c.json({
          intent: 'unrecognized',
          params: { courseHint: null, topic: null, count: null, message: null },
          confirmation: "Command not recognised. Try saying 'What's my schedule today' or 'Mark attendance'.",
          unrecognized: true,
        });
      }

      return c.json({
        intent: parsed.intent || 'unrecognized',
        params: {
          courseHint: parsed.params?.courseHint || null,
          topic: parsed.params?.topic || null,
          count: parsed.params?.count || null,
          message: parsed.params?.message || null,
        },
        confirmation: parsed.confirmation || 'Action recognised.',
        unrecognized: parsed.unrecognized === true,
      });
    } catch (llmErr) {
      console.warn('[AI voice LLM fallback] LLM query failed:', llmErr);
      return c.json({
        intent: 'unrecognized',
        params: { courseHint: null, topic: null, count: null, message: null },
        confirmation: "Command not recognised. Try saying 'What's my schedule today' or 'Mark attendance'.",
        unrecognized: true,
      });
    }
  } catch (err: any) {
    console.error('[AI voice] Error:', err);
    return c.json({ error: 'AI voice service error. Please try again.' }, 500);
  }
});

export default ai;

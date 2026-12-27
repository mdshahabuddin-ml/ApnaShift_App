// Preset security questions for self-service password reset (no OTP).
// Answers are bcrypt-hashed at write time; compare with bcrypt.compare.
// Normalization: trim + lowercase + collapse internal whitespace so
// "  Rahul   Dev " === "rahul dev".
import bcrypt from 'bcryptjs';

export const SECURITY_QUESTIONS = [
  { key: 'first_school', text: 'What was the name of your first school?' },
  { key: 'birth_city', text: 'What city were you born in?' },
  { key: 'pet_name', text: 'What was the name of your first pet?' },
  { key: 'mother_maiden', text: "What is your mother's maiden name?" },
  { key: 'first_job', text: 'What was the name of your first job?' },
];

export const QUESTION_BY_KEY = Object.fromEntries(
  SECURITY_QUESTIONS.map((q) => [q.key, q]),
);

export const QUESTIONS_PER_ACCOUNT = 2;

export function normalizeAnswer(v) {
  return String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function questionText(key) {
  return QUESTION_BY_KEY[key]?.text ?? key;
}

/** [{key, text}] — registration UI / forgot-password ke liye. */
export function publicQuestions() {
  return SECURITY_QUESTIONS.map(({ key, text }) => ({ key, text }));
}

export async function hashAnswer(answer, rounds) {
  return bcrypt.hash(normalizeAnswer(answer), rounds);
}

export async function verifyAnswer(answer, hash) {
  return bcrypt.compare(normalizeAnswer(answer), hash);
}

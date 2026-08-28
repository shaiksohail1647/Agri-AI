import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";

import { supabase } from "./supabase";

const scrypt = promisify(scryptCallback);

export type User = {
  id: string;
  name: string;
  email: string;
};

type StoredUser = User & {
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
};

type PasswordReset = {
  email: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
};

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function resetCodeHash(email: string, code: string) {
  return createHash("sha256")
    .update(
      `${process.env.AUTH_RESET_SECRET || "agriai-development-reset-secret"}:${normalizeEmail(email)}:${code}`,
    )
    .digest("hex");
}

async function hashPassword(password: string, salt: string) {
  return (
    (await scrypt(password, salt, 64)) as Buffer
  ).toString("hex");
}

function publicUser(user: StoredUser): User {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
  };
}

function mapStoredUser(row: any): StoredUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    createdAt: row.created_at,
  };
}

/**
 * Find a user by email and verify their password.
 */
export async function findUser(
  email: string,
  password: string,
): Promise<User | null> {
  const cleanEmail = normalizeEmail(email);

  const { data, error } = await supabase
    .from("users")
    .select(
      "id, name, email, password_hash, password_salt, created_at",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (error) {
    throw new Error(`Unable to access user database: ${error.message}`);
  }

  if (!data) {
    return null;
  }

  const user = mapStoredUser(data);

  const supplied = Buffer.from(
    await hashPassword(password, user.passwordSalt),
    "hex",
  );

  const expected = Buffer.from(user.passwordHash, "hex");

  if (
    expected.length !== supplied.length ||
    !timingSafeEqual(expected, supplied)
  ) {
    return null;
  }

  return publicUser(user);
}

/**
 * Create a new user account.
 */
export async function createUser(
  name: string,
  email: string,
  password: string,
): Promise<User> {
  const cleanName = name.trim().replace(/\s+/g, " ");
  const cleanEmail = normalizeEmail(email);

  if (cleanName.length < 2 || cleanName.length > 80) {
    throw new Error("Enter your name (2–80 characters).");
  }

  if (!/^\S+@\S+\.\S+$/.test(cleanEmail) || cleanEmail.length > 254) {
    throw new Error("Enter a valid email address.");
  }

  if (password.length < 8 || password.length > 128) {
    throw new Error("Use a password with 8–128 characters.");
  }

  // Check whether the email already exists.
  const { data: existingUser, error: lookupError } = await supabase
    .from("users")
    .select("id")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (lookupError) {
    throw new Error(
      `Unable to check existing account: ${lookupError.message}`,
    );
  }

  if (existingUser) {
    throw new Error("An account with this email already exists.");
  }

  const passwordSalt = randomBytes(16).toString("hex");

  const user: StoredUser = {
    id: crypto.randomUUID(),
    name: cleanName,
    email: cleanEmail,
    passwordSalt,
    passwordHash: await hashPassword(password, passwordSalt),
    createdAt: new Date().toISOString(),
  };

  const { error: insertError } = await supabase.from("users").insert({
    id: user.id,
    name: user.name,
    email: user.email,
    password_hash: user.passwordHash,
    password_salt: user.passwordSalt,
    created_at: user.createdAt,
  });

  if (insertError) {
    // Handle the unique-email constraint gracefully.
    if (insertError.code === "23505") {
      throw new Error("An account with this email already exists.");
    }

    throw new Error(
      `Unable to create account: ${insertError.message}`,
    );
  }

  return publicUser(user);
}

/**
 * Create a password reset code.
 */
export async function createPasswordReset(
  email: string,
): Promise<{ user: User; code: string } | null> {
  const cleanEmail = normalizeEmail(email);

  const { data, error } = await supabase
    .from("users")
    .select(
      "id, name, email, password_hash, password_salt, created_at",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Unable to access user database: ${error.message}`,
    );
  }

  if (!data) {
    return null;
  }

  const user = mapStoredUser(data);

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");

  const expiresAt = new Date(
    Date.now() + 15 * 60 * 1000,
  ).toISOString();

  const codeHash = resetCodeHash(cleanEmail, code);

  // Remove any previous reset code for this email.
  const { error: deleteError } = await supabase
    .from("password_resets")
    .delete()
    .eq("email", cleanEmail);

  if (deleteError) {
    throw new Error(
      `Unable to create password reset: ${deleteError.message}`,
    );
  }

  const { error: insertError } = await supabase
    .from("password_resets")
    .insert({
      email: cleanEmail,
      code_hash: codeHash,
      expires_at: expiresAt,
      attempts: 0,
    });

  if (insertError) {
    throw new Error(
      `Unable to create password reset: ${insertError.message}`,
    );
  }

  return {
    user: publicUser(user),
    code,
  };
}

/**
 * Reset a user's password using the verification code.
 */
export async function resetPassword(
  email: string,
  code: string,
  password: string,
): Promise<void> {
  const cleanEmail = normalizeEmail(email);

  if (!/^\d{6}$/.test(code)) {
    throw new Error("Enter the 6-digit verification code.");
  }

  if (password.length < 8 || password.length > 128) {
    throw new Error("Use a password with 8–128 characters.");
  }

  const { data: resetData, error: resetError } = await supabase
    .from("password_resets")
    .select("email, code_hash, expires_at, attempts")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (resetError) {
    throw new Error(
      `Unable to access password reset: ${resetError.message}`,
    );
  }

  if (!resetData) {
    throw new Error(
      "This verification code has expired. Request a new one.",
    );
  }

  const reset: PasswordReset = {
    email: resetData.email,
    codeHash: resetData.code_hash,
    expiresAt: new Date(resetData.expires_at).getTime(),
    attempts: resetData.attempts,
  };

  if (
    reset.expiresAt < Date.now() ||
    reset.attempts >= 5
  ) {
    throw new Error(
      "This verification code has expired. Request a new one.",
    );
  }

  if (
    reset.codeHash !== resetCodeHash(cleanEmail, code)
  ) {
    const { error: updateError } = await supabase
      .from("password_resets")
      .update({
        attempts: reset.attempts + 1,
      })
      .eq("email", cleanEmail);

    if (updateError) {
      throw new Error(
        `Unable to update reset attempt: ${updateError.message}`,
      );
    }

    throw new Error(
      "That verification code is incorrect.",
    );
  }

  const { data: userData, error: userError } = await supabase
    .from("users")
    .select(
      "id, name, email, password_hash, password_salt, created_at",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (userError) {
    throw new Error(
      `Unable to access user database: ${userError.message}`,
    );
  }

  if (!userData) {
    throw new Error(
      "This verification code has expired. Request a new one.",
    );
  }

  const passwordSalt = randomBytes(16).toString("hex");

  const passwordHash = await hashPassword(
    password,
    passwordSalt,
  );

  const { error: updateUserError } = await supabase
    .from("users")
    .update({
      password_salt: passwordSalt,
      password_hash: passwordHash,
    })
    .eq("email", cleanEmail);

  if (updateUserError) {
    throw new Error(
      `Unable to update password: ${updateUserError.message}`,
    );
  }

  const { error: deleteResetError } = await supabase
    .from("password_resets")
    .delete()
    .eq("email", cleanEmail);

  if (deleteResetError) {
    throw new Error(
      `Unable to remove password reset: ${deleteResetError.message}`,
    );
  }
}

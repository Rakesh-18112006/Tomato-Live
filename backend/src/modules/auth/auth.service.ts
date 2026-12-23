import jwt, { type SignOptions } from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import type { AuthPayload, UserRole } from '../../types/express.js';
import { Errors } from '../../utils/errors.js';
import { User, type IUser } from './user.model.js';

const SALT_ROUNDS = 10;

export function signToken(payload: AuthPayload): string {
  const options: SignOptions = {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  };
  return jwt.sign(payload, env.JWT_SECRET, options);
}

export function verifyToken(token: string): AuthPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as AuthPayload;
    if (!decoded.userId || !decoded.role) {
      throw Errors.unauthorized('Invalid token payload');
    }
    return decoded;
  } catch {
    throw Errors.unauthorized('Invalid or expired token');
  }
}

export function userToAuthPayload(user: IUser): AuthPayload {
  return {
    userId: user._id.toString(),
    role: user.role,
    email: user.email,
    name: user.name,
  };
}

export async function registerUser(input: {
  name: string;
  email: string;
  password: string;
  role: UserRole;
}): Promise<{ user: { id: string; name: string; email: string; role: UserRole }; token: string }> {
  const existing = await User.findOne({ email: input.email.toLowerCase() }).lean();
  if (existing) {
    throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
  const user = await User.create({
    name: input.name,
    email: input.email.toLowerCase(),
    passwordHash,
    role: input.role,
  });

  const token = signToken(userToAuthPayload(user));
  return {
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
    },
    token,
  };
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<{ user: { id: string; name: string; email: string; role: UserRole }; token: string }> {
  const user = await User.findOne({ email: input.email.toLowerCase() }).select('+passwordHash');
  if (!user) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const match = await bcrypt.compare(input.password, user.passwordHash);
  if (!match) {
    throw Errors.unauthorized('Invalid email or password');
  }

  const token = signToken(userToAuthPayload(user));
  return {
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
    },
    token,
  };
}

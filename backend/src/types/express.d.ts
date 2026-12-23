export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthPayload {
  userId: string;
  role: UserRole;
  email: string;
  name: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
      rawBody?: string;
    }
  }
}

export {};

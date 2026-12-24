import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  throw new Error("JWT_SECRET must be set in server/.env (at least 32 characters)");
}

const TOKEN_LIFETIME_SECONDS = 7 * 24 * 3600;

export function signToken(userId: number): string {
  return jwt.sign({ sub: String(userId) }, SECRET as string, {
    algorithm: "HS256",
    expiresIn: TOKEN_LIFETIME_SECONDS,
  });
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  try {
    const payload = jwt.verify(token, SECRET as string, { algorithms: ["HS256"] }) as jwt.JwtPayload;
    res.locals.userId = Number(payload.sub);
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}
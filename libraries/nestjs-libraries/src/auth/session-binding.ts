import { Session } from '@prisma/client';
import { UsersService } from '@postmill-ai/nestjs-libraries/database/prisma/users/users.service';

export async function getValidSession(
  users: Pick<UsersService, 'getSessionById'>,
  userId: string,
  sessionId: string
): Promise<Session | null> {
  const session = await users.getSessionById(sessionId);
  if (
    !session ||
    session.userId !== userId ||
    session.revokedAt ||
    session.expiresAt <= new Date()
  ) {
    return null;
  }

  return session;
}

-- Prevent TOTP replay by recording the last accepted time step per user.
ALTER TABLE "MFASettings" ADD COLUMN "lastTotpStep" INTEGER;

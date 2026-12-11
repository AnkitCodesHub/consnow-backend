/**
 * Import this first in a test that loads AuthModule: the module reads JWT_SECRET the moment it
 * is imported, so the value has to exist before that import runs.
 */
process.env.JWT_SECRET ||= 'test-only-jwt-secret';

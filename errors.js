export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}
export const notFound = (what) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = () => new AppError(403, 'FORBIDDEN', 'You cannot do this');

export function errorHandler(err, req, res, _next) {
  const status = err.name === 'ZodError' ? 400 : err.status || 500;
  let { code, message, details } = err;
  if (err.name === 'ZodError') {
    code = 'VALIDATION_ERROR';
    message = 'Invalid request';
    details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  } else if (err.type === 'entity.parse.failed') {
    code = 'INVALID_JSON';
    message = 'Body is not valid JSON';
  } else if (status >= 500) {
    console.error(err);
    code = 'INTERNAL_ERROR';
    message = 'Something went wrong';
  }
  res.status(status).json({ error: { code: code || 'ERROR', message, ...(details && { details }) } });
}

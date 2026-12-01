import type { ErrorRequestHandler } from "express";

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    error.status === 413
  ) {
    res.status(413).json({
      code: "REQUEST_TOO_LARGE",
      message: "Request body exceeds the limit.",
    });
    return;
  }

  if (
    error instanceof SyntaxError &&
    "status" in error &&
    error.status === 400
  ) {
    res.status(400).json({
      code: "INVALID_JSON",
      message: "Invalid JSON body",
    });
    return;
  }

  res.status(500).json({
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
};

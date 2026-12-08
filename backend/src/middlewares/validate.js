const AppError = require("../utils/AppError");

// Validates req[source] with a zod schema and replaces it with the cleaned data.
module.exports =
  (schema, source = "body") =>
  (req, res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const details = result.error.issues.map((i) => ({
        field: i.path.join("."),
        message: i.message,
      }));
      return next(
        new AppError(400, "VALIDATION_ERROR", "Invalid input", details),
      );
    }

    if (source === "body") {
      req.body = result.data;
    } else {
      // req.query is a read-only getter in Express 5, so define an own property instead.
      Object.defineProperty(req, source, {
        value: result.data,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    next();
  };

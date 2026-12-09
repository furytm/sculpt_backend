import dotenv from "dotenv";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import membershipRoutes from "./membership/membership.route.js";
import classPurchaseRoutes from "./class-purchase/class-purchase.route.js";
import paymentRoutes from "./payment/payment.routes.js";
import bookingRoutes from "./booking/booking.routes.js";
import authRoutes from "./auth/auth.routes.js";
import scheduleRoutes from "./schedule/schedule.routes.js";
import adminRoutes from "./admin/admin.route.js";
import membershipActivationRoutes from "./membership-activation/membership-activation.route.js";
import swaggerUi from "swagger-ui-express";
import swaggerSpec from "./config/swagger.js";
import journalRoutes from './journal/journal.routes.js';
import publicJournalRoutes from './journal/journal.public.routes.js';
import { requestContextMiddleware, REQUEST_ID_HEADER } from "./observability/request-context.js";
import { errorHandler } from "./observability/error-handler.js";
import memberHealthSafetyRoutes from "./health-safety/member-health-safety.routes.js";



dotenv.config();

const app = express();

// A request ID for every request (X-Request-Id response header), and the
// request context used by structured and activity logging.
app.use(requestContextMiddleware);

// =====================================================
// PAYMISH WEBHOOK
// Must receive the raw body for HMAC signature verification
// =====================================================

app.use(
  "/api/payments/webhook",
  express.raw({
    type: "application/json",
  })
);

// Normal JSON parser for all other routes
app.use(express.json());

// Swagger MUST have /api-docs here
app.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec)
);
app.use(cookieParser());
// CORS
app.use(
  cors({
    origin: true,
    credentials: true,
    // Lets the browser read the request ID, for support.
    exposedHeaders: [REQUEST_ID_HEADER],
  })
);


// Routes
app.use("/api/auth", authRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/memberships", membershipRoutes);
app.use("/api/class-purchases", classPurchaseRoutes);
app.use("/api/schedules", scheduleRoutes);
app.use("/api/admin", adminRoutes);
app.use('/api/journal', publicJournalRoutes);
app.use(
  "/api/membership-activation",
  membershipActivationRoutes
);
app.use('/api/admin/journal', journalRoutes);
// Member self-service (signed-in members).
app.use("/api/members", memberHealthSafetyRoutes);

// Last: errors no route handled (malformed JSON, escaped exceptions)
// get a JSON response with the request ID instead of Express's HTML page.
app.use(errorHandler);

export default app;
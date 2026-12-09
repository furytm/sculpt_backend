import { Request, Response } from "express";
import { describeError, sendErrorResponse } from "../observability/errors.js";
import { logger } from "../observability/logger.js";
import classPurchaseService from "./class-purchase.service.js";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const classPurchaseController = {
  /** GET /api/class-purchases/mat-pilates: price and validity. */
  async getMatPilatesOffer(_req: Request, res: Response) {
    try {
      const data = await classPurchaseService.getMatPilatesOffer();
      return res.status(200).json({ success: true, data });
    } catch (error) {
      return sendErrorResponse(res, describeError(error), { success: false }, "Mat Pilates is not available right now.");
    }
  },

  /**
   * POST /api/class-purchases/mat-pilates
   * Body: { sessionId, fullName, email, phone, healthDeclaration: { accepted: true, notes? } }
   * The price is never taken from the request.
   */
  async initiateMatPilates(req: Request, res: Response) {
    const sessionId = text(req.body?.sessionId);
    const fullName = text(req.body?.fullName);
    const email = text(req.body?.email);
    const phone = text(req.body?.phone);
    const healthDeclaration = req.body?.healthDeclaration;

    const missing = [
      !sessionId && "sessionId",
      !fullName && "fullName",
      !email && "email",
      !phone && "phone",
    ].filter(Boolean);

    if (missing.length) {
      return res.status(400).json({
        success: false,
        message: "Session, name, email and phone are required.",
        missingFields: missing,
      });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Enter a valid email address." });
    }

    if (healthDeclaration?.accepted !== true) {
      return res.status(400).json({
        success: false,
        message: "You must accept the Health Declaration to book this class.",
      });
    }

    try {
      const data = await classPurchaseService.initiateMatPilatesPurchase({
        sessionId,
        fullName,
        email,
        phone,
        userId: req.user?.userId ?? null,
        healthDeclaration: {
          accepted: true,
          notes: typeof healthDeclaration?.notes === "string" ? healthDeclaration.notes : null,
        },
      });

      return res.status(201).json({ success: true, message: "Mat Pilates payment initialized.", data });
    } catch (error) {
      const description = describeError(error);
      if (description.kind !== "business") {
        logger.error("class_purchase.initiate_failed", {
          errorCode: description.code,
          errorMessage: description.logMessage,
          stack: description.logStack,
        });
      }
      return sendErrorResponse(res, description, { success: false }, "Could not start the Mat Pilates payment.");
    }
  },

  /** GET /api/class-purchases/confirmation/:reference (no personal data). */
  async getConfirmation(req: Request, res: Response) {
    try {
      const data = await classPurchaseService.getConfirmation(String(req.params.reference ?? ""));
      if (!data) {
        return res.status(404).json({ success: false, message: "Class purchase not found." });
      }
      return res.status(200).json({ success: true, data });
    } catch (error) {
      return sendErrorResponse(res, describeError(error), { success: false }, "Could not load the class purchase.");
    }
  },
};

export default classPurchaseController;

import { Router } from "express";
import optionalAuthenticate from "../middleware/Optionalauthenticat.js";
import classPurchaseController from "./class-purchase.controller.js";

const router = Router();

// Mat Pilates: price and validity.
router.get("/mat-pilates", classPurchaseController.getMatPilatesOffer);

// Mat Pilates: pay for one selected session (guest or signed in).
router.post("/mat-pilates", optionalAuthenticate, classPurchaseController.initiateMatPilates);

// Confirmation page status, by payment reference.
router.get("/confirmation/:reference", classPurchaseController.getConfirmation);

export default router;

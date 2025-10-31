// routes/whatsApp.js

import express from "express";
import Booking from "../models/Booking.js";
import {
  sendMessage,
  sendButtonsMessage,
  sendListMessage,
} from "../utils/whatsapp.js";
import {
  getAvailableSlotsForDate,
  createEvent,
  ensureAuth,
} from "../utils/googleCalendar.js";
import { formatUserDate } from "../utils/dateHelpers.js";
import dotenv from "dotenv";
import { createPaymentLink } from "../utils/payments.js";
dotenv.config();

const router = express.Router();

const isSlotAvailable = async (centre, sport, date, timeSlot) => {
  try {
    const existing = await Booking.findOne({
      centre,
      sport,
      date,
      time_slot: timeSlot,
    });
    return !existing; // true if available, false if taken
  } catch (err) {
    console.error("Error checking slot availability:", err);
    return false; // Fail safe - assume not available if error
  }
};

// verification
router.get("/", (req, res) => {
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode && token === VERIFY_TOKEN) {
    console.log("Webhook verified");
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

router.post("/", async (req, res) => {
  try {
    const entry = req.body.entry?.[0];
    const changes = entry?.changes?.[0]?.value;
    const message = changes?.messages?.[0];
    if (!message) return res.sendStatus(200);

    // early filter
    const messageId = message?.id || null;
    const interactiveRaw = message?.interactive || null;
    const hasButton = !!interactiveRaw?.button_reply;
    const hasList = !!interactiveRaw?.list_reply;
    const hasText = !!message?.text?.body;
    if (!hasButton && !hasList && !hasText) return res.sendStatus(200);

    const incomingText = message.text?.body?.trim();
    const interactive = interactiveRaw || {};
    if (interactive && Object.keys(interactive).length)
      console.log("DEBUG incoming interactive payload:", interactive);

    const buttonReply = interactive?.button_reply || null;
    const listReply = interactive?.list_reply || null;

    const buttonReplyId = buttonReply?.id ?? null;
    const buttonReplyTitle = buttonReply?.title ?? null;
    const listReplyId = listReply?.id ?? null;
    const listReplyTitle = listReply?.title ?? null;

    const msgRaw =
      listReplyId ||
      buttonReplyId ||
      listReplyTitle ||
      buttonReplyTitle ||
      incomingText ||
      "";
    const msg = String(msgRaw || "").trim();
    const msgLower = msg.toLowerCase();
    const from = message.from;

    let booking = await Booking.findOne({ phone: from });
    if (!booking) {
      booking = await Booking.findOneAndUpdate(
        { phone: from },
        { phone: from, step: "sport_selection", meta: {} },
        { upsert: true, new: true },
      );
      await sendButtonsMessage(
        from,
        "🏓 Welcome to Sports Booking Bot!\nLet's get started. Which sport would you like to play?",
        [
          { id: "sport_pickleball", title: "Pickleball" },
          { id: "sport_padel", title: "Padel" },
        ],
      );
      return res.sendStatus(200);
    }
    router.post("/notify", async (req, res) => {
      try {
        const { phone, text } = req.body;
        if (!phone || !text) {
          console.warn("⚠️ Missing phone or text in /whatsapp/notify request");
          return res.status(400).json({ error: "Missing phone or text" });
        }

        console.log("📨 /whatsapp/notify received:", { phone, text });
        await sendMessage(phone, text);
        return res
          .status(200)
          .json({ success: true, message: "WhatsApp message sent" });
      } catch (err) {
        console.error("🔥 Error in /whatsapp/notify:", err.message);
        return res.status(500).json({ error: "Failed to send message" });
      }
    });

    // dedupe by messageId
    if (messageId) {
      booking.meta = booking.meta || {};
      if (
        booking.meta.lastMessageId &&
        booking.meta.lastMessageId === messageId
      ) {
        console.log("DEBUG: duplicate webhook ignored", messageId);
        return res.sendStatus(200);
      }
      booking.meta.lastMessageId = messageId;
      await Booking.findOneAndUpdate(
        { phone: from },
        { $set: { "meta.lastMessageId": messageId } },
        { new: true, upsert: false },
      );
    }

    // universal exit
    if (msgLower === "exit" || msgLower === "cancel") {
      await Booking.deleteOne({ phone: from });
      await sendMessage(
        from,
        "❌ Booking cancelled. Type '1' or 'Start' anytime to start again.",
      );
      return res.sendStatus(200);
    }

    const normalizeSlot = (s) =>
      String(s || "")
        .replace(/\s+/g, " ")
        .replace(/–|—|−/g, "-")
        .trim();
    const extractTimes = (slotStr) => {
      const m = String(slotStr || "").match(
        /(\d{1,2}:\d{2}).*?(\d{1,2}:\d{2})/,
      );
      if (!m) return null;
      return { start: m[1].padStart(5, "0"), end: m[2].padStart(5, "0") };
    };

    // flow
    switch (booking.step) {
      case "sport_selection": {
        if (
          msg === "sport_pickleball" ||
          msg === "sport_padel" ||
          msgLower.includes("pickle") ||
          msgLower.includes("padel")
        ) {
          booking.sport =
            msg === "sport_padel" || msgLower.includes("padel")
              ? "Padel"
              : "Pickleball";
          booking.step = "centre_selection";
          await booking.save();
          await sendButtonsMessage(
            from,
            `Great choice! You've selected ${booking.sport}.\nWhich center would you like to book at?`,
            [
              { id: "centre_jw", title: "JW Marriott" },
              { id: "centre_taj", title: "Taj West End" },
              { id: "centre_itc", title: "ITC Gardenia" },
            ],
          );
        } else {
          await sendMessage(
            from,
            "Please choose a sport by tapping a button (Pickleball / Padel).",
          );
        }
        break;
      }

      case "centre_selection": {
        if (["centre_jw", "centre_taj", "centre_itc"].includes(msg)) {
          booking.centre =
            msg === "centre_jw"
              ? "JW Marriott"
              : msg === "centre_taj"
                ? "Taj West End"
                : "ITC Gardenia";
          booking.step = "date_selection";
          await booking.save();
          await sendButtonsMessage(
            from,
            `Perfect! You've selected ${booking.centre}.\nWhen would you like to play?`,
            [
              { id: "date_today", title: "Today" },
              { id: "date_this_week", title: "This Week" },
              { id: "date_other", title: "Other Dates" },
            ],
          );
        } else {
          await sendMessage(from, "Please choose a center using the buttons.");
        }
        break;
      }

      case "date_selection": {
        if (msg === "date_today") {
          const todayIso = new Date().toISOString().slice(0, 10);
          const slots = await getAvailableSlotsForDate(todayIso);
          if (!slots || !slots.length) {
            await sendMessage(
              from,
              "❗ Sorry, no slots available today. Please choose another option.",
            );
            await sendButtonsMessage(from, "Choose a date:", [
              { id: "date_this_week", title: "This Week" },
              { id: "date_other", title: "Other Dates" },
            ]);
            return res.sendStatus(200);
          }
          booking.date = todayIso;
          booking.step = "time_selection";
          booking.meta = booking.meta || {};
          booking.meta.lastDateRows = [
            { id: `date_${todayIso}`, iso: todayIso },
          ];
          await Booking.findOneAndUpdate(
            { phone: from },
            {
              $set: {
                date: booking.date,
                step: booking.step,
                meta: booking.meta,
              },
            },
            { new: true },
          );
          await sendButtonsMessage(
            from,
            `Great! You've selected ${formatUserDate(todayIso)}.\nChoose time of day:`,
            [
              { id: "tod_morning", title: "Morning" },
              { id: "tod_afternoon", title: "Afternoon" },
              { id: "tod_evening", title: "Evening" },
            ],
          );
        } else if (msg === "date_this_week") {
          const dates = [];
          for (let i = 0; i < 7; i++) {
            const d = new Date();
            d.setDate(d.getDate() + i);
            dates.push(d.toISOString().slice(0, 10));
          }
          const rows = dates.slice(0, 10).map((iso) => ({
            id: `date_${iso}`,
            title: formatUserDate(iso),
            description: iso,
          }));
          booking.meta = booking.meta || {};
          booking.meta.lastDateRows = rows.map((r) => ({
            id: r.id,
            iso: r.description,
          }));
          await Booking.findOneAndUpdate(
            { phone: from },
            { $set: { meta: booking.meta } },
            { new: true },
          );
          await sendListMessage(from, "Select a date this week:", [
            { title: "Available dates", rows },
          ]);
        } else if (msg === "date_other") {
          const now = new Date();
          const weeks = [];
          for (let wk = 1; wk <= 3; wk++) {
            const start = new Date();
            start.setDate(now.getDate() + wk * 7);
            const label = `Week ${wk} starting ${start.toISOString().slice(0, 10)}`;
            weeks.push({
              id: `week_${wk}`,
              title: label,
              startIso: start.toISOString().slice(0, 10),
            });
          }
          booking.meta = booking.meta || {};
          booking.meta.otherWeeks = weeks;
          await Booking.findOneAndUpdate(
            { phone: from },
            { $set: { meta: booking.meta } },
            { new: true },
          );
          const buttons = weeks.map((w, i) => ({
            id: w.id,
            title: `Week ${i + 1}`,
          }));
          await sendButtonsMessage(
            from,
            "Select which week (other dates):",
            buttons,
          );
        } else if (msg.startsWith("date_")) {
          const iso = msg.replace("date_", "");
          booking.date = iso;
          booking.step = "time_selection";
          await Booking.findOneAndUpdate(
            { phone: from },
            { $set: { date: booking.date, step: booking.step } },
            { new: true },
          );
          await sendButtonsMessage(
            from,
            `Great! You've selected ${formatUserDate(iso)}.\nChoose time of day:`,
            [
              { id: "tod_morning", title: "Morning" },
              { id: "tod_afternoon", title: "Afternoon" },
              { id: "tod_evening", title: "Evening" },
            ],
          );
        } else if (msg.startsWith("week_")) {
          const weekIndex = Number(msg.split("_")[1]);
          const week = (booking.meta?.otherWeeks || [])[weekIndex - 1];
          if (!week) {
            await sendMessage(
              from,
              "Invalid week selection. Please pick again.",
            );
            return res.sendStatus(200);
          }
          const start = new Date(week.startIso);
          const dayList = [];
          for (let i = 0; i < 7; i++) {
            const d = new Date(start);
            d.setDate(start.getDate() + i);
            const iso = d.toISOString().slice(0, 10);
            dayList.push({
              id: `date_${iso}`,
              title: formatUserDate(iso),
              description: iso,
            });
          }
          booking.meta = booking.meta || {};
          booking.meta.lastDateRows = dayList.map((r) => ({
            id: r.id,
            iso: r.description,
          }));
          booking.step = "date_selection";
          await Booking.findOneAndUpdate(
            { phone: from },
            { $set: { meta: booking.meta, step: booking.step } },
            { new: true },
          );
          await sendListMessage(from, "Select a date from the week:", [
            { title: "Week dates", rows: dayList },
          ]);
        } else {
          if (booking.meta?.lastDateRows && /^\d+$/.test(msg)) {
            const idx = Number(msg) - 1;
            const target = booking.meta.lastDateRows[idx];
            if (target) {
              booking.date = target.iso;
              booking.step = "time_selection";
              await Booking.findOneAndUpdate(
                { phone: from },
                { $set: { date: booking.date, step: booking.step } },
                { new: true },
              );
              await sendButtonsMessage(
                from,
                `Great! You've selected ${formatUserDate(target.iso)}.\nChoose time of day:`,
                [
                  { id: "tod_morning", title: "Morning" },
                  { id: "tod_afternoon", title: "Afternoon" },
                  { id: "tod_evening", title: "Evening" },
                ],
              );
            } else {
              await sendMessage(
                from,
                "Please choose a valid option from the list.",
              );
            }
          } else {
            await sendMessage(
              from,
              "Please choose 'Today', 'This Week' or 'Other Dates' using the buttons.",
            );
          }
        }
        break;
      }

      case "time_selection": {
        console.log(
          "DEBUG booking.meta before time_selection:",
          booking.meta || null,
        );

        if (["tod_morning", "tod_afternoon", "tod_evening"].includes(msg)) {
          let templateSlots = [];
          if (msg === "tod_morning") {
            templateSlots = [
              "06:00 - 07:00",
              "07:00 - 08:00",
              "08:00 - 09:00",
              "09:00 - 10:00",
              "10:00 - 11:00",
              "11:00 - 12:00",
            ];
          } else if (msg === "tod_afternoon") {
            templateSlots = [
              "12:00 - 13:00",
              "13:00 - 14:00",
              "14:00 - 15:00",
              "15:00 - 16:00",
              "16:00 - 17:00",
            ];
          } else {
            templateSlots = [
              "17:00 - 18:00",
              "18:00 - 19:00",
              "19:00 - 20:00",
              "20:00 - 21:00",
              "21:00 - 22:00",
            ];
          }

          let slotsAvail = [];
          try {
            slotsAvail = await getAvailableSlotsForDate(booking.date);
            if (!Array.isArray(slotsAvail)) slotsAvail = [];
          } catch (err) {
            console.warn(
              "getAvailableSlotsForDate error:",
              err?.message || err,
            );
            slotsAvail = [];
          }

          console.log("DEBUG: templateSlots:", templateSlots);
          console.log("DEBUG: slotsAvail (raw):", slotsAvail);

          const normalizedAvail = slotsAvail.map(normalizeSlot);
          const uniqAvail = Array.from(new Set(normalizedAvail));

          let available = templateSlots.filter((t) =>
            uniqAvail.includes(normalizeSlot(t)),
          );

          if (!available.length && uniqAvail.length) {
            const availRanges = uniqAvail.map(extractTimes).filter(Boolean);
            if (availRanges.length) {
              available = templateSlots.filter((t) => {
                const tt = extractTimes(t);
                if (!tt) return false;
                return availRanges.some(
                  (a) => a.start === tt.start && a.end === tt.end,
                );
              });
            }
          }

          // 🔥 NEW: Filter out slots that are already booked in DB
          const availableAfterDBCheck = [];
          for (const slot of available) {
            const isAvail = await isSlotAvailable(
              booking.centre,
              booking.sport,
              booking.date,
              slot,
            );
            if (isAvail) {
              availableAfterDBCheck.push(slot);
            }
          }
          available = availableAfterDBCheck;

          if (!available.length && uniqAvail.length) {
            // Check if ALL slots from calendar are booked in DB
            const anyCalendarSlotAvailable = [];
            for (const slot of uniqAvail) {
              const isAvail = await isSlotAvailable(
                booking.centre,
                booking.sport,
                booking.date,
                slot,
              );
              if (isAvail) {
                anyCalendarSlotAvailable.push(slot);
              }
            }

            if (!anyCalendarSlotAvailable.length) {
              await sendMessage(
                from,
                `😔 Sorry, all slots for ${formatUserDate(booking.date)} are fully booked. Please choose another date.`,
              );
              booking.step = "date_selection";
              await booking.save();
              await sendButtonsMessage(from, "When would you like to play?", [
                { id: "date_today", title: "Today" },
                { id: "date_this_week", title: "This Week" },
                { id: "date_other", title: "Other Dates" },
              ]);
              return res.sendStatus(200);
            }

            // Show available slots from calendar that aren't in this time of day
            const slotMap = {};
            const currentSlots = [];
            anyCalendarSlotAvailable.forEach((s, i) => {
              const id = `slot_${i}`;
              slotMap[id] = s;
              currentSlots.push(s);
            });

            booking = await Booking.findOneAndUpdate(
              { phone: from },
              {
                $set: {
                  "meta.slotMap": slotMap,
                  "meta.currentSlots": currentSlots,
                },
              },
              { new: true, upsert: false },
            );

            console.log("DEBUG saved slotMap to DB:", booking?.meta?.slotMap);
            console.log(
              "DEBUG saved currentSlots to DB:",
              booking?.meta?.currentSlots,
            );

            await sendMessage(
              from,
              `No available slots in that time of day. Here are other slots available on ${formatUserDate(booking.date)}:`,
            );

            const rows = Object.entries(booking.meta.slotMap).map(
              ([id, title]) => ({ id, title, description: title }),
            );
            await sendListMessage(
              from,
              `Available time slots for ${formatUserDate(booking.date)}:`,
              [{ title: "Slots", rows }],
            );
            return res.sendStatus(200);
          }

          if (!available.length) {
            await sendMessage(
              from,
              "Sorry, no available slots in that time of day. All slots are booked. Please pick another time or date.",
            );
            await sendButtonsMessage(from, "Choose time of day:", [
              { id: "tod_morning", title: "Morning" },
              { id: "tod_afternoon", title: "Afternoon" },
              { id: "tod_evening", title: "Evening" },
            ]);
            return res.sendStatus(200);
          }

          booking.meta = booking.meta || {};
          booking.meta.slotMap = {};
          booking.meta.currentSlots = [];
          const uniqAvailable = Array.from(
            new Set(available.map(normalizeSlot)),
          );
          uniqAvailable.forEach((s, i) => {
            const id = `slot_${i}`;
            booking.meta.slotMap[id] = s;
            booking.meta.currentSlots.push(s);
          });

          booking = await Booking.findOneAndUpdate(
            { phone: from },
            {
              $set: {
                "meta.slotMap": booking.meta.slotMap,
                "meta.currentSlots": booking.meta.currentSlots,
              },
            },
            { new: true, upsert: false },
          );

          console.log(
            "DEBUG saved template slotMap to DB:",
            booking?.meta?.slotMap,
          );

          if (booking.meta.currentSlots.length <= 3) {
            const btns = Object.entries(booking.meta.slotMap).map(
              ([id, title]) => ({ id, title }),
            );
            await sendButtonsMessage(
              from,
              `Available time slots for ${formatUserDate(booking.date)}:`,
              btns,
            );
          } else {
            const rows = Object.entries(booking.meta.slotMap).map(
              ([id, title]) => ({ id, title, description: title }),
            );
            await sendListMessage(
              from,
              `Available time slots for ${formatUserDate(booking.date)}:`,
              [{ title: "Slots", rows }],
            );
          }
          return res.sendStatus(200);
        }

        // user selected a slot
        booking = await Booking.findOne({ phone: from });
        console.log("DEBUG booking reloaded for resolution:", booking?.meta);

        console.log("DEBUG resolving chosen, msg:", msg);
        console.log("DEBUG booking.meta.slotMap:", booking?.meta?.slotMap);
        console.log(
          "DEBUG booking.meta.currentSlots:",
          booking?.meta?.currentSlots,
        );

        let chosen = null;
        if (booking?.meta?.slotMap && booking.meta.slotMap[msg]) {
          chosen = booking.meta.slotMap[msg];
          console.log("DEBUG matched by slotMap id =>", chosen);
        } else if (/^\d+$/.test(msg) && booking?.meta?.currentSlots) {
          const idx = Number(msg) - 1;
          chosen = booking.meta.currentSlots?.[idx];
          console.log("DEBUG matched by numeric index =>", chosen);
        } else if (booking?.meta?.currentSlots?.includes(msg)) {
          chosen = msg;
          console.log("DEBUG matched by exact title =>", chosen);
        } else {
          const normMsg = normalizeSlot(msg).toLowerCase();
          chosen =
            (booking?.meta?.currentSlots || []).find(
              (c) => normalizeSlot(c).toLowerCase() === normMsg,
            ) || null;
          console.log("DEBUG matched by normalized =>", chosen);
        }

        if (!chosen) {
          await sendMessage(
            from,
            "Please select a valid time slot (reply with number or tap a button).",
          );
          return res.sendStatus(200);
        }

        // 🔥 NEW: Check if slot is still available in DB FIRST
        const stillAvailableInDB = await isSlotAvailable(
          booking.centre,
          booking.sport,
          booking.date,
          chosen,
        );

        if (!stillAvailableInDB) {
          await sendMessage(
            from,
            "❌ Sorry, that slot was just booked by someone else! Please choose another time slot.",
          );

          // Refresh the available slots from calendar
          let slotsNow = [];
          try {
            slotsNow = await getAvailableSlotsForDate(booking.date);
            if (!Array.isArray(slotsNow)) slotsNow = [];
          } catch (err) {
            console.warn(
              "getAvailableSlotsForDate error:",
              err?.message || err,
            );
            slotsNow = [];
          }

          // Filter out slots that are already booked in DB
          const normalizedNow = Array.from(
            new Set(slotsNow.map(normalizeSlot)),
          );
          const availableInDB = [];

          for (const slot of normalizedNow) {
            const isAvail = await isSlotAvailable(
              booking.centre,
              booking.sport,
              booking.date,
              slot,
            );
            if (isAvail) {
              availableInDB.push(slot);
            }
          }

          if (!availableInDB.length) {
            await sendMessage(
              from,
              "😔 Unfortunately, all slots for this date are now fully booked. Please choose another date.",
            );
            booking.step = "date_selection";
            await booking.save();
            await sendButtonsMessage(from, "When would you like to play?", [
              { id: "date_today", title: "Today" },
              { id: "date_this_week", title: "This Week" },
              { id: "date_other", title: "Other Dates" },
            ]);
            return res.sendStatus(200);
          }

          // Update available slots and show them again
          booking.meta = booking.meta || {};
          booking.meta.slotMap = {};
          booking.meta.currentSlots = availableInDB;
          availableInDB.forEach((s, i) => {
            booking.meta.slotMap[`slot_${i}`] = s;
          });

          await Booking.findOneAndUpdate(
            { phone: from },
            {
              $set: {
                "meta.slotMap": booking.meta.slotMap,
                "meta.currentSlots": booking.meta.currentSlots,
              },
            },
            { new: true },
          );

          const rows = Object.entries(booking.meta.slotMap).map(
            ([id, title]) => ({
              id,
              title,
              description: title,
            }),
          );
          await sendListMessage(
            from,
            `Available slots for ${formatUserDate(booking.date)}:`,
            [{ title: "Available Slots", rows }],
          );

          return res.sendStatus(200);
        }

        // Check calendar availability
        let slotsNow = [];
        try {
          slotsNow = await getAvailableSlotsForDate(booking.date);
          if (!Array.isArray(slotsNow)) slotsNow = [];
        } catch (err) {
          console.warn(
            "getAvailableSlotsForDate error on final check:",
            err?.message || err,
          );
          slotsNow = [];
        }

        const normalizedNow = Array.from(new Set(slotsNow.map(normalizeSlot)));
        if (!normalizedNow.includes(normalizeSlot(chosen))) {
          await sendMessage(
            from,
            "❌ Sorry that slot is no longer available in the calendar. Please pick another slot.",
          );
          booking.meta.currentSlots = (booking.meta.currentSlots || []).filter(
            (s) => normalizedNow.includes(normalizeSlot(s)),
          );
          booking.meta.slotMap = {};
          booking.meta.currentSlots.forEach(
            (s, i) => (booking.meta.slotMap[`slot_${i}`] = s),
          );
          await Booking.findOneAndUpdate(
            { phone: from },
            {
              $set: {
                "meta.slotMap": booking.meta.slotMap,
                "meta.currentSlots": booking.meta.currentSlots,
              },
            },
          );
          return res.sendStatus(200);
        }

        // ✅ Slot is available in both DB and Calendar - proceed
        booking.time_slot = chosen;
        booking.step = "player_count";

        // 🔥 NEW: Wrap save in try-catch for duplicate key errors
        try {
          await booking.save();
          console.log(
            `✅ Booking updated for ${booking.phone}: ${booking.date} ${booking.time_slot}`,
          );

          await sendButtonsMessage(
            from,
            `Perfect! You've chosen ${chosen}.\nHow many players?`,
            [
              { id: "players_2", title: "2 players" },
              { id: "players_3", title: "3 players" },
              { id: "players_4", title: "4 players" },
            ],
          );
        } catch (err) {
          if (err.code === 11000) {
            // MongoDB duplicate key error
            console.error("Duplicate booking attempt caught:", err);
            await sendMessage(
              from,
              "❌ This slot was just booked by someone else! Please choose another time slot.",
            );
            booking.step = "time_selection";
            await Booking.findOneAndUpdate(
              { phone: from },
              { $set: { step: "time_selection", time_slot: null } },
              { new: true },
            );
            // Show time of day options again
            await sendButtonsMessage(
              from,
              `Choose time of day for ${formatUserDate(booking.date)}:`,
              [
                { id: "tod_morning", title: "Morning" },
                { id: "tod_afternoon", title: "Afternoon" },
                { id: "tod_evening", title: "Evening" },
              ],
            );
            return res.sendStatus(200);
          }
          throw err; // Re-throw if it's not a duplicate key error
        }

        return res.sendStatus(200);
      }

      case "player_count": {
        if (
          ["players_2", "players_3", "players_4"].includes(msg) ||
          /^\d+$/.test(msg)
        ) {
          const num = msg.startsWith("players_")
            ? Number(msg.split("_")[1])
            : Number(msg);
          booking.players = num;
          booking.step = "addons_selection";
          await booking.save();

          await sendMessage(
            from,
            "Would you like to add any additional services?\n1. Spa (₹2000)\n2. Gym Access (₹500)\n3. Sauna (₹800)\n4. No thanks, proceed to payment\n\nPlease reply with the number of your choice.",
          );
        } else {
          await sendMessage(
            from,
            "Please choose player count using the buttons (2/3/4) or send a number.",
          );
        }
        break;
      }

      case "addons_selection": {
        if (/^[1-4]$/.test(msg)) {
          const map = { 1: "spa", 2: "gym", 3: "sauna", 4: "none" };
          const choice = map[msg];
          booking.addons = choice === "none" ? [] : [choice];

          // 💰 Always set total to ₹1
          booking.totalAmount = 1;

          booking.step = "collect_contact";
          await booking.save();

          await sendMessage(from, "Please provide your full name:");
        } else {
          await sendMessage(
            from,
            "Please reply 1, 2, 3 or 4 to choose add-ons.",
          );
        }
        break;
      }

      case "collect_contact": {
        if (!msg || msg.length < 2) {
          await sendMessage(from, "Please provide a valid full name.");
        } else {
          booking.name = msg;
          booking.step = "payment";
          await booking.save();

          // create razorpay payment link and send to user
          try {
            const link = await createPaymentLink(
              booking,
              booking.totalAmount || 0,
            );
            await sendMessage(
              from,
              `Please complete your payment using this link:\n\n${link}\n\nWe'll confirm automatically when payment is received.`,
            );
            // do not show Done/Cancel buttons anymore
          } catch (err) {
            console.error(
              "Failed to create payment link:",
              err?.message || err,
            );
            await sendMessage(
              from,
              "Sorry, we couldn't create a payment link right now. Try again later or type 'Cancel' to abort.",
            );
          }
        }
        break;
      }

      case "payment": {
        // because we auto-confirm via webhook, this step can be minimal
        await sendMessage(
          from,
          "We confirm payments automatically — no action needed. If you've already paid, wait a moment for confirmation.",
        );
        break;
      }

      default:
        // reset flow
        await Booking.findOneAndUpdate(
          { phone: from },
          { $set: { step: "sport_selection" } },
          { new: true, upsert: false },
        );
        await sendButtonsMessage(
          from,
          "🏓 Welcome back! Which sport would you like to play?",
          [
            { id: "sport_pickleball", title: "Pickleball" },
            { id: "sport_padel", title: "Padel" },
          ],
        );
        break;
    }

    await booking.save().catch(() => {});
    return res.sendStatus(200);
  } catch (err) {
    console.error("Webhook Error:", err);
    return res.sendStatus(500);
  }
});

export default router;

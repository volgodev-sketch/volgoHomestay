/**
 * HomestayCalendar
 * Clean, simple date picker matching Airbnb/Booking.com UX:
 * - Click 1: sets check-in
 * - Click 2: sets check-out (if no booked dates in range)
 * - If booked dates are in between, reset to new check-in
 * - Clicking again after both dates are selected resets everything
 */
class HomestayCalendar {
  constructor(containerId, options = {}) {
    this.container = document.getElementById(containerId);
    if (!this.container) return;

    this.bookedDates = new Set(options.bookedDates || []);
    this.getDayPrice = options.getDayPrice || null;
    // Nights closed by a booking rule rather than a booking (e.g. Fri/Sat when
    // booking single rooms). Shown differently, with an explanation on hover.
    this.isRestricted = options.isRestricted || (() => false); // (dateStr) => boolean
    this.restrictedLabel = options.restrictedLabel || 'Not available for this booking';
    this.onSelectionChange = options.onSelectionChange || (() => { });

    // Show current month
    const now = new Date();
    this.viewYear = now.getFullYear();
    this.viewMonth = now.getMonth();
    // Lock: cannot navigate before this month
    this.minYear = now.getFullYear();
    this.minMonth = now.getMonth();

    this.checkIn = null; // Date object
    this.checkOut = null; // Date object
    this.hoverDate = null; // Date object (for range preview)
    this.adults = 2;
    this.children = 0;
    this.maxGuests = options.maxGuests || 6;

    this._build();
  }

  /* ─────────────────────────────── public API ─── */

  setBookedDates(dates, isRestricted, restrictedLabel) {
    this.bookedDates = new Set(dates);
    this.isRestricted = typeof isRestricted === 'function' ? isRestricted : () => false;
    if (restrictedLabel) this.restrictedLabel = restrictedLabel;

    const restrLegend = this.container.querySelector('.cal-legend-restricted');
    if (restrLegend) {
      restrLegend.style.display = (typeof isRestricted === 'function') ? 'inline-flex' : 'none';
    }

    // Drop a selection that is no longer possible (e.g. guest switched from
    // the whole villa to single rooms over a weekend).
    if (this.checkIn && this._isClosed(this._fmt(this.checkIn))) {
      this.checkIn = null; this.checkOut = null;
      this._drawGrid(); this._notify(); return;
    }
    if (this.checkIn && this.checkOut && this._hasBookedBetween(this.checkIn, this.checkOut)) {
      this.checkOut = null;
      this._drawGrid(); this._notify(); return;
    }
    this._drawGrid();
  }

  _isClosed(dateStr) {
    return this.bookedDates.has(dateStr) || this.isRestricted(dateStr);
  }

  setMaxGuests(max) {
    this.maxGuests = max;
    if (this.adults + this.children > max) {
      this.children = Math.max(0, max - this.adults);
      if (this.adults + this.children > max) {
        this.adults = max;
      }
    }
  }

  /* ─────────────────────────────── build DOM ─── */

  _build() {
    this.container.innerHTML = `
      <div class="calendar-wrapper">
        <div class="calendar-header">
          <button type="button" class="btn-cal-prev" aria-label="Previous month">
            <svg viewBox="0 0 24 24" width="18" height="18"><path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z" fill="currentColor"/></svg>
          </button>
          <span class="calendar-month-year"></span>
          <button type="button" class="btn-cal-next" aria-label="Next month">
            <svg viewBox="0 0 24 24" width="18" height="18"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z" fill="currentColor"/></svg>
          </button>
        </div>

        <div class="calendar-legend-bar" style="display: none;">
          <span class="cal-legend-item"><span class="cal-legend-dot cal-dot-avail"></span> Available</span>
          <span class="cal-legend-item"><span class="cal-legend-dot cal-dot-booked"></span> Booked</span>
          <span class="cal-legend-item cal-legend-restricted" style="display: none;"><span class="cal-legend-dot cal-dot-restricted"></span> Villa Only</span>
        </div>

        <div class="calendar-weekdays">
          <span>Su</span><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span>
        </div>

        <div class="calendar-grid"></div>

        <div class="selection-summary" style="display: none;">
          <div class="date-summary-box">
            <div class="summary-label">Check-in</div>
            <div class="summary-value checkin-val">Select date</div>
          </div>
          <div class="date-summary-box">
            <div class="summary-label">Check-out</div>
            <div class="summary-value checkout-val">Select date</div>
          </div>
        </div>
      </div>
    `;

    this._drawGrid();
    this._attachEvents();
  }

  /* ─────────────────────────────── render grid ─── */

  _drawGrid() {
    const label = this.container.querySelector('.calendar-month-year');
    const grid = this.container.querySelector('.calendar-grid');

    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];

    label.textContent = `${MONTHS[this.viewMonth]} ${this.viewYear}`;
    grid.innerHTML = '';

    // Disable prev button when on current month
    if (this._btnPrev) {
      const atMin = this.viewYear === this.minYear && this.viewMonth === this.minMonth;
      this._btnPrev.disabled = atMin;
      this._btnPrev.style.opacity = atMin ? '0.25' : '1';
      this._btnPrev.style.cursor = atMin ? 'not-allowed' : 'pointer';
    }

    const today = this._midnight(new Date());
    const firstWd = new Date(this.viewYear, this.viewMonth, 1).getDay();
    const daysIn = new Date(this.viewYear, this.viewMonth + 1, 0).getDate();
    const prevEnd = new Date(this.viewYear, this.viewMonth, 0).getDate();

    const ciMs = this.checkIn ? this.checkIn.getTime() : null;
    const coMs = this.checkOut ? this.checkOut.getTime() : null;
    const hvMs = this.hoverDate ? this.hoverDate.getTime() : null;

    // First closed night after check-in. Guests may check OUT that morning,
    // but can't stay past it.
    let capMs = null;
    if (ciMs && !coMs) {
      const d = new Date(this.checkIn);
      for (let i = 0; i < 366; i++) {
        d.setDate(d.getDate() + 1);
        if (this._isClosed(this._fmt(d))) { capMs = this._midnight(d).getTime(); break; }
      }
    }

    // Filler cells from previous month
    for (let i = firstWd; i > 0; i--) {
      const el = document.createElement('div');
      el.className = 'calendar-day empty-day';
      el.textContent = prevEnd - i + 1;
      grid.appendChild(el);
    }

    // Actual day cells
    for (let d = 1; d <= daysIn; d++) {
      const date = this._midnight(new Date(this.viewYear, this.viewMonth, d));
      const ms = date.getTime();
      const dateStr = this._fmt(date);
      // Disable past dates, today, and dates > 365 days in future
      const isPast = ms <= today.getTime();
      const isTooFar = ms > today.getTime() + (365 * 24 * 60 * 60 * 1000);
      const isBooked = this.bookedDates.has(dateStr);
      const isRestricted = !isBooked && this.isRestricted(dateStr);
      const isCheckoutOnly = capMs !== null && ms === capMs && !isPast && !isTooFar;

      const el = document.createElement('div');
      el.className = 'calendar-day';
      const dayPrice = (!isPast && !isTooFar && !isBooked && !isRestricted && typeof this.getDayPrice === 'function')
        ? this.getDayPrice(dateStr)
        : 0;
      if (dayPrice > 0) {
        el.innerHTML = `<span class="cal-day-num">${d}</span><span class="cal-day-price">${Number(dayPrice).toLocaleString('en-IN')}</span>`;
      } else {
        el.textContent = d;
      }
      el.dataset.date = dateStr;
      el.dataset.ms = ms;

      if (isCheckoutOnly) {
        // Booked/closed night, but fine as a check-out morning
        el.classList.add('available', 'checkout-only');
        el.title = 'Check-out only';
        if (hvMs && ms === hvMs) el.classList.add('hover-range', 'hover-end');
      } else if (isBooked) {
        // Explicitly Booked / Reserved Date
        el.classList.add('unavailable', 'booked');
        el.title = 'Already Booked / Reserved';
      } else if (isRestricted) {
        // Restricted date (e.g. Fri/Sat whole villa only)
        el.classList.add('unavailable', 'restricted');
        el.title = this.restrictedLabel || 'Fri & Sat: Whole villa only';
      } else if (isPast || isTooFar) {
        // Past or too far
        el.classList.add('unavailable', 'past');
        el.title = isPast ? 'Past date' : 'Date beyond 1 year';
      } else if (capMs !== null && ms > capMs) {
        // Soft disabled: beyond a booked cap after check-in
        // Still clickable (resets check-in), but styled as unavailable
        el.classList.add('cap-blocked');
      } else {
        el.classList.add('available');

        // Apply selection highlights
        if (ciMs && ms === ciMs) el.classList.add('selected-start');
        if (coMs && ms === coMs) el.classList.add('selected-end');
        if (ciMs && coMs && ms > ciMs && ms < coMs) el.classList.add('in-range');
        if (ciMs && !coMs) {
          if (hvMs && ms > ciMs && ms < hvMs) el.classList.add('hover-range');
          if (hvMs && ms === hvMs) el.classList.add('hover-range', 'hover-end');
        }
      }

      grid.appendChild(el);
    }

    this._drawSummary();
  }


  _drawSummary() {
    const ci = this.container.querySelector('.checkin-val');
    const co = this.container.querySelector('.checkout-val');
    if (ci) ci.textContent = this.checkIn ? this._display(this.checkIn) : 'Select date';
    if (co) co.textContent = this.checkOut ? this._display(this.checkOut) : 'Select date';
  }

  /* ─────────────────────────────── events ─── */

  _attachEvents() {
    // Month navigation
    this._btnPrev = this.container.querySelector('.btn-cal-prev');
    this._btnNext = this.container.querySelector('.btn-cal-next');

    this._btnPrev.addEventListener('click', () => {
      // Don't go before the current real-world month
      if (this.viewYear === this.minYear && this.viewMonth === this.minMonth) return;
      if (this.viewMonth === 0) { this.viewMonth = 11; this.viewYear--; }
      else this.viewMonth--;
      this._drawGrid();
    });

    this._btnNext.addEventListener('click', () => {
      if (this.viewMonth === 11) { this.viewMonth = 0; this.viewYear++; }
      else this.viewMonth++;
      this._drawGrid();
    });

    const grid = this.container.querySelector('.calendar-grid');

    // Click: date selection
    grid.addEventListener('click', (e) => {
      const cell = e.target.closest('.calendar-day');
      if (!cell || cell.classList.contains('empty-day')) return;

      if (cell.classList.contains('booked')) {
        cell.classList.add('cell-shake');
        setTimeout(() => cell.classList.remove('cell-shake'), 350);
        return;
      }
      if (cell.classList.contains('unavailable')) return;

      const ms = Number(cell.dataset.ms);
      const date = new Date(ms);

      if (!this.checkIn || (this.checkIn && this.checkOut)) {
        // State A → No selection or both selected: start fresh
        this.checkIn = date;
        this.checkOut = null;
      } else {
        // State B → Check-in set, picking check-out
        if (ms <= this.checkIn.getTime()) {
          // Clicked same or earlier date: move check-in
          this.checkIn = date;
          this.checkOut = null;
        } else if (this._hasBookedBetween(this.checkIn, date)) {
          // Booked gap in range: reset check-in to clicked date
          this.checkIn = date;
          this.checkOut = null;
        } else {
          // Valid check-out
          this.checkOut = date;
        }
      }

      this.hoverDate = null;
      this._drawGrid();
      this._notify();
    });

    // Hover: range preview
    grid.addEventListener('mousemove', (e) => {
      if (!this.checkIn || this.checkOut) return;
      const cell = e.target.closest('.calendar-day.available');
      if (!cell) { this._clearHover(); return; }
      const ms = Number(cell.dataset.ms);
      if (ms <= this.checkIn.getTime()) { this._clearHover(); return; }
      if (ms === (this.hoverDate ? this.hoverDate.getTime() : null)) return; // no change
      this.hoverDate = new Date(ms);
      this._drawGrid();
    });

    grid.addEventListener('mouseleave', () => this._clearHover());

  }

  _clearHover() {
    if (this.hoverDate) {
      this.hoverDate = null;
      this._drawGrid();
    }
  }

  /* ─────────────────────────────── helpers ─── */

  _midnight(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  _fmt(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  _strToMs(str) {
    const [y, m, d] = str.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
  }

  _display(date) {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  _hasBookedBetween(start, end) {
    // Checks for any closed night from start (inclusive) to end (exclusive)
    const startMs = start.getTime();
    const endMs = end.getTime();
    // Nights from check-in up to (not including) check-out must all be open.
    const d = new Date(startMs);
    while (d.getTime() < endMs) {
      if (this._isClosed(this._fmt(d))) return true;
      d.setDate(d.getDate() + 1);
    }
    return false;
  }

  _notify() {
    this.onSelectionChange({
      checkIn: this.checkIn,
      checkOut: this.checkOut,
      adults: this.adults,
      children: this.children
    });
  }
}

window.HomestayCalendar = HomestayCalendar;

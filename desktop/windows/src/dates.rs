//! Converts between MTP date text and the day counts Windows uses (`VT_DATE`).

const SECONDS_PER_DAY: i64 = 86_400;
/// Days from 1899-12-30, where Windows starts counting, to 1970-01-01.
const VARIANT_EPOCH_TO_UNIX: i64 = 25_569;

/// Days since 1970-01-01 (Howard Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    (year_of_era + era * 400 + i64::from(month <= 2), month, day)
}

/// Formats seconds since 1970 as `YYYYMMDDThhmmss`.
pub fn mtp_from_unix(seconds: i64) -> String {
    let (year, month, day) = civil_from_days(seconds.div_euclid(SECONDS_PER_DAY));
    let time = seconds.rem_euclid(SECONDS_PER_DAY);
    let (hour, minute, second) = (time / 3_600, time / 60 % 60, time % 60);
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}")
}

/// Empty when the value cannot be a real date.
pub fn mtp_from_variant(date: f64) -> String {
    if !date.is_finite() || !(1.0..2_958_466.0).contains(&date) {
        return String::new();
    }
    // Rounding absorbs the day count's floating-point error.
    let seconds = (date * SECONDS_PER_DAY as f64).round() as i64;
    mtp_from_unix(seconds - VARIANT_EPOCH_TO_UNIX * SECONDS_PER_DAY)
}

/// Reads `YYYYMMDDThhmmss`, ignoring any fraction or zone after it.
pub fn variant_from_mtp(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    if bytes.len() < 15 || bytes[8] != b'T' {
        return None;
    }
    let number = |from: usize, to: usize| -> Option<i64> {
        let digits = &bytes[from..to];
        if !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        Some(digits.iter().fold(0, |total, digit| total * 10 + i64::from(digit - b'0')))
    };
    let (year, month, day) = (number(0, 4)?, number(4, 6)?, number(6, 8)?);
    let (hour, minute, second) = (number(9, 11)?, number(11, 13)?, number(13, 15)?);
    if !(1900..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = days_from_civil(year, month, day) + VARIANT_EPOCH_TO_UNIX;
    let seconds = hour * 3_600 + minute * 60 + second;
    Some(days as f64 + seconds as f64 / SECONDS_PER_DAY as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_dates_windows_documents() {
        // From the OLE Automation date documentation.
        assert_eq!(variant_from_mtp("19000101T000000"), Some(2.0));
        assert_eq!(variant_from_mtp("19000104T060000"), Some(5.25));
        assert_eq!(mtp_from_variant(5.25), "19000104T060000");
    }

    #[test]
    fn keeps_every_second_through_a_round_trip() {
        for text in ["20240229T235959", "20261228T200001", "20000301T000000", "19991231T115959"] {
            assert_eq!(mtp_from_variant(variant_from_mtp(text).unwrap()), text);
        }
        assert_eq!(variant_from_mtp("20261228T200001Z"), variant_from_mtp("20261228T200001"));
    }

    #[test]
    fn refuses_values_that_are_not_dates() {
        for text in ["", "20261328T000000", "2026-12-28T20:00", "20261228T2000é1"] {
            assert_eq!(variant_from_mtp(text), None);
        }
        assert_eq!(mtp_from_variant(0.0), "");
        assert_eq!(mtp_from_variant(f64::NAN), "");
    }
}

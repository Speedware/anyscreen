package com.anyscreen.player

import org.json.JSONObject
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

data class SchedulePlanItem(
    val id: String,
    val daysOfWeek: Set<Int>,
    val startTime: String,
    val endTime: String,
    val timezone: String,
    val startDate: String?,
    val endDate: String?,
    val updatedAt: String,
    val playable: Playlist?,
)

data class SchedulePlan(
    val schedules: List<SchedulePlanItem>,
    val default: Playlist?,
    val rotation: Int,
    val autoscale: Boolean,
    val useSchedule: Boolean,
) {
    fun resolveNow(now: Long = System.currentTimeMillis()): Pair<String?, Playlist?> {
        var best: SchedulePlanItem? = null
        for (schedule in schedules) {
            if (!isActive(schedule, now)) continue
            if (best == null || schedule.updatedAt > best.updatedAt) best = schedule
        }
        return if (best != null) best.id to best.playable else null to default
    }

    companion object {
        private fun isActive(schedule: SchedulePlanItem, now: Long): Boolean {
            val start = schedule.startTime
            val end = schedule.endTime
            if (start == end) return false
            val cal = Calendar.getInstance(TimeZone.getTimeZone(schedule.timezone)).apply { timeInMillis = now }
            val time = String.format(Locale.US, "%02d:%02d", cal.get(Calendar.HOUR_OF_DAY), cal.get(Calendar.MINUTE))
            val showing = if (start < end) time >= start && (time < end || end == "23:59") else time >= start || time < end
            if (!showing) return false
            if (schedule.endDate != null && localDate(cal) > schedule.endDate) return false
            if (start > end && time < end) cal.add(Calendar.DAY_OF_MONTH, -1)
            if (schedule.startDate != null && localDate(cal) < schedule.startDate) return false
            return cal.get(Calendar.DAY_OF_WEEK) - 1 in schedule.daysOfWeek
        }

        private fun localDate(cal: Calendar): String = String.format(
            Locale.US, "%04d-%02d-%02d", cal.get(Calendar.YEAR), cal.get(Calendar.MONTH) + 1, cal.get(Calendar.DAY_OF_MONTH),
        )

        fun fromResponse(body: String, baseUrl: String): SchedulePlan {
            val root = JSONObject(body)
            val schedulesJson = root.getJSONArray("schedules")
            val schedules = mutableListOf<SchedulePlanItem>()
            for (i in 0 until schedulesJson.length()) {
                val s = schedulesJson.getJSONObject(i)
                val daysJson = s.getJSONArray("daysOfWeek")
                val days = mutableSetOf<Int>()
                for (j in 0 until daysJson.length()) days.add(daysJson.getInt(j))
                schedules.add(
                    SchedulePlanItem(
                        id = s.getString("id"),
                        daysOfWeek = days,
                        startTime = s.getString("startTime"),
                        endTime = s.getString("endTime"),
                        timezone = s.optString("timezone", "UTC"),
                        startDate = if (s.isNull("startDate")) null else s.getString("startDate"),
                        endDate = if (s.isNull("endDate")) null else s.getString("endDate"),
                        updatedAt = s.optString("updatedAt", ""),
                        playable = parsePlayable(s.optJSONObject("playable"), baseUrl),
                    )
                )
            }
            val rotation = root.optInt("rotation", 0).let { if (it in setOf(0, 90, 180, 270)) it else 0 }
            return SchedulePlan(
                schedules = schedules,
                default = parsePlayable(root.optJSONObject("default"), baseUrl),
                rotation = rotation,
                autoscale = root.optBoolean("autoscale", true),
                useSchedule = root.optBoolean("useSchedule", false),
            )
        }
    }
}

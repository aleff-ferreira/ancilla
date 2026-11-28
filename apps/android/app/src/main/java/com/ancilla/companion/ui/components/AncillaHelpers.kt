package com.ancilla.companion.ui.components

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

object AncillaFormatters {
    fun formatBytes(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val mb = bytes / (1024.0 * 1024.0)
        return when {
            mb >= 1024.0 -> String.format(Locale.US, "%.2f GB", mb / 1024.0)
            mb >= 1.0 -> String.format(Locale.US, "%.1f MB", mb)
            bytes >= 1024L -> "${bytes / 1024L} KB"
            else -> "$bytes B"
        }
    }

    fun formatRelativeTime(timestampMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        if (timestampMs <= 0L) return ""
        val diff = (nowMs - timestampMs).coerceAtLeast(0L)
        val minutes = diff / 60_000L
        val hours = diff / 3_600_000L
        val days = diff / 86_400_000L
        return when {
            minutes < 1L -> "Just now"
            minutes < 60L -> "${minutes}m ago"
            hours < 24L -> "${hours}h ago"
            days == 1L -> "Yesterday"
            days < 7L -> "${days}d ago"
            else -> SimpleDateFormat("MMM d", Locale.US).format(Date(timestampMs))
        }
    }

    fun humanConversationTitle(id: String, title: String): String {
        val cleanTitle = title.trim()
        if (cleanTitle.isNotEmpty()) return cleanTitle
        if (id == "default") return "Main Conversation"
        val stripped = id.removePrefix("cv_").removePrefix("mob-")
        return "Thread ${stripped.take(8)}"
    }
}

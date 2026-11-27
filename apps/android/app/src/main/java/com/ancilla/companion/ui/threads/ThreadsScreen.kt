package com.ancilla.companion.ui.threads

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ancilla.companion.ui.CompanionUiState

@Composable
fun ThreadsScreen(
    state: CompanionUiState,
    onSelectConversation: (String) -> Unit,
    onNewConversation: () -> Unit,
    onSelectSession: (String) -> Unit,
) {
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Voice & Companion Threads", style = MaterialTheme.typography.titleMedium)
                Button(onClick = onNewConversation) {
                    Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.padding(end = 4.dp))
                    Text("New Thread")
                }
            }
        }

        if (state.conversations.isEmpty()) {
            item {
                Text(
                    text = "No synced conversations yet.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        items(state.conversations, key = { "conv-${it.id}" }) { conv ->
            val selected = conv.id == state.activeConversationId
            Card(
                colors = CardDefaults.cardColors(
                    containerColor = if (selected) {
                        MaterialTheme.colorScheme.primaryContainer
                    } else {
                        MaterialTheme.colorScheme.surfaceVariant
                    },
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { onSelectConversation(conv.id) },
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = conv.title.ifBlank { conv.id },
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        text = "ID: ${conv.id} · ${conv.turns} turns" +
                            (conv.museSession?.let { " · Desktop session $it" } ?: ""),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    conv.project?.let { proj ->
                        Text(text = "Project: $proj", style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }

        item {
            Text(
                text = "Desktop Sessions",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.padding(top = 8.dp),
            )
        }

        if (state.sessions.isEmpty()) {
            item {
                Text(
                    text = "No desktop sessions synced yet.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        items(state.sessions, key = { "sess-${it.id}" }) { sess ->
            val selected = sess.id == state.selectedSessionId
            Card(
                colors = CardDefaults.cardColors(
                    containerColor = if (selected) {
                        MaterialTheme.colorScheme.secondaryContainer
                    } else {
                        MaterialTheme.colorScheme.surfaceVariant
                    },
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { onSelectSession(sess.id) },
            ) {
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(text = sess.title.ifBlank { sess.id }, style = MaterialTheme.typography.titleSmall)
                    Text(
                        text = "Status: ${sess.status} · Provider: ${sess.providerId ?: "default"} · seq ${sess.lastSeq}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (state.selectedSessionEvents.isNotEmpty()) {
            item {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = "Recent Events (${state.selectedSessionId})",
                            style = MaterialTheme.typography.labelLarge,
                        )
                        for (ev in state.selectedSessionEvents.takeLast(8)) {
                            Text(
                                text = "#${ev.seq} ${ev.method}",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
            }
        }
    }
}

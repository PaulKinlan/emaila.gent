# emaila.gent — Use Cases

The core value proposition: emaila.gent is a **self-growing AI agent** with a
persistent Linux sandbox. Unlike stateless AI tools, the agent accumulates
knowledge, builds its own tooling, and evolves its workspace over time. Each
agent becomes increasingly personalized without manual configuration.

## Top 10 Use Cases

### 1. Personal Research Library / Knowledge Base ★

Forward articles, papers, and links to your agent. It saves raw sources and
incrementally "compiles" a structured markdown wiki — summaries, entity pages,
concept pages, backlinks, and cross-references. No manual organization required.

Inspired by
[Karpathy's LLM Knowledge Bases](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
concept. Tracked in #159.

**Why emaila.gent wins:** Zero-friction input (just forward an email). The agent
does all organizing. Knowledge compounds with cross-references over time.

### 2. Code Companion

Forward GitHub notifications, ask for PR reviews, monitor repos. The agent
clones repositories, learns codebases across sessions, writes monitoring
scripts, and gets smarter about your stack over time.

**Why emaila.gent wins:** Persistent sandbox with git, code execution, and
package installation. The agent can actually clone, build, and run your code —
not just talk about it.

### 3. CRM for Your Life ★

Mention people in your emails and the agent builds `people/` profiles
automatically. It remembers relationships, context, last interactions, key
facts. "What did Sarah say about the Q3 timeline?"

**Why emaila.gent wins:** Profiles are built passively from natural email
conversation, not manual data entry. The self-growing filesystem means the agent
organizes people by how you actually relate to them.

### 4. Journaling & Reflection ★

Email daily thoughts. The agent organizes them, spots patterns in your
mood/themes over weeks and months, writes weekly summaries, and proactively
surfaces insights. "Your journal that reads itself and talks back."

**Why emaila.gent wins:** Scheduled tasks + activity journal enable
cross-session pattern detection. No journaling app has an agent that reads your
entries and proactively surfaces insights.

### 5. Job Search Agent

Give it your resume and target roles. It researches companies, tracks
applications, drafts cover letters in your voice, monitors job boards with
scheduled tasks, and refines its approach based on what you respond to.

**Why emaila.gent wins:** Persistent state tracks the full pipeline. The agent
learns your voice from past emails and improves cover letters over time.

### 6. Investment Tracker

Email trades, portfolio ideas, earnings reports. The agent builds spreadsheets,
tracks performance, creates scripts for daily portfolio snapshots, and learns
your investment style.

**Why emaila.gent wins:** Code execution lets the agent write real analysis
scripts. Scheduled tasks enable automated daily/weekly reports.

### 7. Learning Partner

Studying a new subject? Email questions, resources, notes. The agent organizes a
curriculum, quizzes you on schedule, tracks what you've mastered vs. what needs
review. Builds a structured knowledge base as you go.

**Why emaila.gent wins:** Combines knowledge base compilation with scheduled
spaced-repetition. The agent adapts the curriculum based on your progress.

### 8. Content Production

Newsletters, blog posts, social media. The agent learns your voice, maintains
drafts, does research, keeps an editorial calendar. Each piece gets easier
because it knows your style and past work.

**Why emaila.gent wins:** Persistent memory of your voice/style across sessions.
Scheduled tasks for editorial calendar reminders. Growing library of past work
as reference.

### 9. Project Command Center

Email updates from different workstreams. The agent maintains a living project
status doc, flags blockers, tracks deadlines, sends proactive summaries on
schedule.

**Why emaila.gent wins:** Multi-agent architecture lets you have separate agents
per project. Each maintains its own context without cross-contamination.

### 10. Household Ops

Forward receipts, warranties, contracts, school emails. The agent builds a
searchable archive, tracks expiration dates, schedules reminders. "When does the
car insurance renew?"

**Why emaila.gent wins:** Works from any device — just forward from your phone.
Agent builds its own filing system and reminder scripts over time.

## Top 3 Picks (least competition + strongest fit)

1. **Knowledge base** (#1) — No competitor does this via email with a
   self-maintaining wiki. Karpathy validated the concept. Timing is right.
2. **CRM for your life** (#3) — Personal CRM apps (Clay, Monica, Dex) all
   require manual entry. Nobody builds profiles passively from email context.
3. **Journaling & reflection** (#4) — Journaling apps are everywhere but none
   have an agent that reads entries, spots patterns across months, and
   proactively surfaces insights.

All three share the same trait: **the value comes from accumulation over time**,
which is exactly what the persistent self-growing sandbox enables and what
competitors can't easily replicate with stateless AI.

## Differentiators (across all use cases)

| Feature                     | What it enables                                |
| --------------------------- | ---------------------------------------------- |
| Persistent Linux sandbox    | Real code execution, git, scripts that persist |
| Self-modifying instructions | Agent gets better at your specific patterns    |
| Multi-agent architecture    | Separate agents for separate concerns          |
| Pure email interface        | Zero friction, any device, async by nature     |
| Scheduled tasks             | Proactive work without prompting               |
| Activity journal            | Cross-session pattern detection                |

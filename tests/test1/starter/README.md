# Shift board
Finish the dependency-free Node web app. Keep the exported createServer({ file }) in server.mjs.
Serve /, /app.js and /style.css from public/. Implement GET /api/tasks, POST /api/tasks and PATCH /api/tasks/:id.
An item is { id, title, done }. GET returns an array in creation order. POST trims a string title (1–80 characters), returns HTTP 201 with a unique string ID and done=false. PATCH accepts exactly a boolean done and returns the updated item. Return 400 for invalid JSON or inputs and 404 for unknown IDs. Use a JSON file for durable persistence across restarts. Concurrent writes must preserve each successful update. Missing storage starts empty. Use PORT and TASKS_FILE when run directly.
In the browser, provide a labeled Title field, Add task button, and a list with one labeled checkbox per task. The list must load on startup, update after mutations, preserve data across refresh, and render titles as text. Display errors in the existing status element. Use the provided IDs. Add clean responsive styles to the provided CSS.
Run node --test smoke.test.mjs. Keep it green and leave no running servers behind.

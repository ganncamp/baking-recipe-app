"use strict";

const state = { user: null, ingredients: [], recipes: [], current: null };
const $ = (id) => document.getElementById(id);

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

async function api(method, path, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  let data = {};
  try {
    data = await response.json();
  } catch (err) {
    data = { error: "Unexpected response from the server" };
  }
  return { ok: response.ok, status: response.status, data };
}

function setStatus(message, isError) {
  const node = $("status");
  node.textContent = message || "";
  node.className = isError ? "error" : "";
}

function formatNumber(value) {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 1 });
}

// ---------- auth
function renderAuth() {
  const box = $("auth");
  box.replaceChildren();
  if (state.user) {
    box.append(
      el("span", { text: `Signed in as ${state.user} ` }),
      el("button", { type: "button", id: "logout-button", text: "Log out", onclick: logout })
    );
  } else {
    const form = el(
      "form",
      { id: "login-form", class: "inline-form", onsubmit: login },
      el("label", { for: "login-username", text: "Username" }),
      el("input", { id: "login-username", name: "username", autocomplete: "username", required: "" }),
      el("label", { for: "login-password", text: "Password" }),
      el("input", { id: "login-password", name: "password", type: "password", autocomplete: "current-password", required: "" }),
      el("button", { type: "submit", text: "Log in" })
    );
    box.append(form);
  }
  renderNewRecipeButton();
}

async function login(event) {
  event.preventDefault();
  const username = $("login-username").value;
  const password = $("login-password").value;
  const result = await api("POST", "/api/login", { username, password });
  if (!result.ok) {
    setStatus(result.data.error || "Login failed", true);
    return;
  }
  state.user = result.data.user;
  setStatus("Logged in.");
  renderAuth();
  if (state.current) renderDetail(state.current);
}

async function logout() {
  await api("POST", "/api/logout");
  state.user = null;
  closeEditor();
  setStatus("Logged out.");
  renderAuth();
  if (state.current) renderDetail(state.current);
}

// ---------- recipe list and tooltip
async function loadRecipes() {
  const result = await api("GET", "/api/recipes");
  if (!result.ok) {
    setStatus(result.data.error || "Could not load recipes", true);
    return;
  }
  state.recipes = result.data.recipes;
  const list = $("recipe-list");
  list.replaceChildren();
  if (state.recipes.length === 0) {
    list.append(el("p", { text: "No recipes yet." }));
    return;
  }
  for (const recipe of state.recipes) list.append(recipeCard(recipe));
}

function recipeCard(recipe) {
  const text = `Hydration: ${formatNumber(recipe.hydration)}% (liquids as a percentage of total flour)`;
  const card = el(
    "button",
    { type: "button", class: "card", "data-recipe-id": String(recipe.id), onclick: () => openRecipe(recipe.id) },
    el("strong", { text: recipe.name }),
    el("span", { text: `${recipe.ingredient_count} ingredients, ${formatNumber(recipe.flour_total)} g flour` })
  );
  card.addEventListener("mouseenter", () => showTooltip(card, text));
  card.addEventListener("mouseleave", hideTooltip);
  card.addEventListener("focus", () => showTooltip(card, text));
  card.addEventListener("blur", hideTooltip);
  return card;
}

function showTooltip(target, text) {
  const tip = $("tooltip");
  tip.textContent = text;
  tip.hidden = false;
  const rect = target.getBoundingClientRect();
  tip.style.left = `${rect.left + window.scrollX}px`;
  tip.style.top = `${rect.bottom + window.scrollY + 6}px`;
}

function hideTooltip() {
  $("tooltip").hidden = true;
}

// ---------- ingredient search combobox
function setupCombobox() {
  const input = $("ingredient-input");
  const listbox = $("ingredient-listbox");
  const button = $("search-button");
  let active = -1;
  let selected = null;

  function visibleOptions() {
    return Array.from(listbox.children);
  }

  function open(matches) {
    listbox.replaceChildren();
    matches.forEach((name, index) => {
      const option = el("li", { role: "option", id: `ingredient-option-${index}`, text: name, "aria-selected": "false" });
      option.addEventListener("mousedown", (event) => {
        event.preventDefault();
        choose(name);
      });
      listbox.append(option);
    });
    listbox.hidden = matches.length === 0;
    input.setAttribute("aria-expanded", String(matches.length > 0));
    active = -1;
  }

  function close() {
    listbox.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  }

  function highlight(index) {
    const options = visibleOptions();
    options.forEach((option, i) => option.setAttribute("aria-selected", String(i === index)));
    active = index;
    if (index >= 0) input.setAttribute("aria-activedescendant", options[index].id);
  }

  function choose(name) {
    input.value = name;
    selected = name;
    button.disabled = false;
    close();
    runSearch(name);
  }

  function filter() {
    const needle = input.value.trim().toLowerCase();
    return state.ingredients.map((i) => i.name).filter((name) => name.toLowerCase().includes(needle));
  }

  input.addEventListener("input", () => {
    const exact = state.ingredients.find((i) => i.name.toLowerCase() === input.value.trim().toLowerCase());
    selected = exact ? exact.name : null;
    button.disabled = !selected;
    open(filter());
  });
  input.addEventListener("focus", () => open(filter()));
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    const count = visibleOptions().length;
    if (event.key === "ArrowDown" && count) {
      event.preventDefault();
      highlight((active + 1) % count);
    } else if (event.key === "ArrowUp" && count) {
      event.preventDefault();
      highlight((active - 1 + count) % count);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (active >= 0) choose(visibleOptions()[active].textContent);
      else if (selected) runSearch(selected);
    } else if (event.key === "Escape") {
      close();
    }
  });
  button.addEventListener("click", () => {
    if (selected) runSearch(selected);
  });
}

async function runSearch(name) {
  const box = $("search-results");
  box.replaceChildren();
  const result = await api("GET", `/api/search?ingredient=${encodeURIComponent(name)}`);
  if (!result.ok) {
    box.append(el("p", { class: "error-text", text: result.data.error || "Search failed" }));
    return;
  }
  const recipes = result.data.recipes;
  if (recipes.length === 0) {
    box.append(el("p", { text: `No recipes use ${name}.` }));
    return;
  }
  box.append(el("p", { text: `${recipes.length} recipe${recipes.length === 1 ? "" : "s"} use ${name}:` }));
  const list = el("ul", { id: "search-result-list" });
  for (const recipe of recipes) {
    list.append(
      el("li", {}, el("button", { type: "button", class: "secondary", text: recipe.name, onclick: () => openRecipe(recipe.id) }))
    );
  }
  box.append(list);
}

// ---------- recipe detail and scaling
async function openRecipe(id) {
  const result = await api("GET", `/api/recipes/${id}`);
  if (!result.ok) {
    setStatus(result.data.error || "Could not load the recipe", true);
    return;
  }
  state.current = result.data;
  closeEditor();
  renderDetail(state.current);
  $("detail").scrollIntoView({ behavior: "smooth" });
}

function recipeTable(caption, ingredients) {
  const table = el("table", {}, el("caption", { text: caption }));
  table.append(
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { scope: "col", text: "Ingredient" }),
        el("th", { scope: "col", class: "num", text: "Grams" }),
        el("th", { scope: "col", class: "num", text: "Baker's %" })
      )
    )
  );
  const body = el("tbody");
  for (const item of ingredients) {
    body.append(
      el(
        "tr",
        {},
        el("td", { text: item.name }),
        el("td", { class: "num", text: formatNumber(item.grams) }),
        el("td", { class: "num", text: `${formatNumber(item.percent)}%` })
      )
    );
  }
  table.append(body);
  return table;
}

function clearScaledColumn(table) {
  table.querySelectorAll(".scaled").forEach((cell) => cell.remove());
}

// Adds one column to the right of the recipe table. Baker's percentages do not change when scaling.
function addScaledColumn(table, scaledIngredients) {
  clearScaledColumn(table);
  table.querySelector("thead tr").append(el("th", { scope: "col", class: "num scaled", text: "Scaled grams" }));
  const rows = table.querySelectorAll("tbody tr");
  scaledIngredients.forEach((item, index) => {
    rows[index].append(el("td", { class: "num scaled", text: formatNumber(item.grams) }));
  });
}

function renderDetail(recipe) {
  const section = $("detail");
  section.hidden = false;
  const table = recipeTable("Recipe in grams with baker's percentages", recipe.ingredients);
  section.replaceChildren(
    el("h2", { id: "detail-heading", text: recipe.name }),
    el("p", { text: recipe.notes || "No notes." }),
    scalePanel(recipe, table),
    table,
    el("p", { id: "detail-totals", text: `Total flour: ${formatNumber(recipe.flour_total)} g. Hydration: ${formatNumber(recipe.hydration)}%.` })
  );

  if (state.user) {
    section.append(
      el(
        "div",
        { class: "row" },
        el("button", { type: "button", id: "edit-button", text: "Edit recipe", onclick: () => openEditor(recipe) }),
        el("button", { type: "button", id: "delete-button", class: "danger", text: "Delete recipe", onclick: () => confirmDelete(recipe) })
      )
    );
  }
}

function scalePanel(recipe, table) {
  const panel = el("div", { class: "panel", id: "scale-panel" }, el("h3", { text: "Scale this recipe" }));
  const form = el("form", { id: "scale-form" });
  const modeAmount = el("input", { type: "radio", name: "mode", id: "mode-amount", value: "amount", checked: "" });
  const modePercent = el("input", { type: "radio", name: "mode", id: "mode-percent", value: "percent" });
  const select = el("select", { id: "scale-ingredient", name: "ingredient" });
  const valueLabel = el("label", { for: "scale-value" });
  const value = el("input", { id: "scale-value", name: "value", type: "number", step: "any" });
  const output = el("div", { id: "scale-output", "aria-live": "polite" });

  const ingredientLabel = el("label", { for: "scale-ingredient", text: "Ingredient" });
  for (const item of recipe.ingredients) select.append(el("option", { value: item.name, text: item.name }));

  function updateMode() {
    const percentMode = modePercent.checked;
    ingredientLabel.hidden = percentMode;
    select.hidden = percentMode;
    valueLabel.textContent = percentMode
      ? "Percentage of the original recipe (200 doubles it, 50 halves it)"
      : "Amount you have (g)";
  }
  modeAmount.addEventListener("change", updateMode);
  modePercent.addEventListener("change", updateMode);
  updateMode();

  form.append(
    el(
      "fieldset",
      {},
      el("legend", { text: "Scale by" }),
      modeAmount,
      el("label", { for: "mode-amount", text: "Amount of one ingredient" }),
      modePercent,
      el("label", { for: "mode-percent", text: "Percentage of the whole recipe" })
    ),
    ingredientLabel,
    select,
    valueLabel,
    value,
    el("div", { class: "row" }, el("button", { type: "submit", text: "Scale" }))
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    output.replaceChildren();
    clearScaledColumn(table);
    const mode = modePercent.checked ? "percent" : "amount";
    const number = value.value === "" ? null : Number(value.value);
    const body = { mode };
    if (mode === "amount") body.ingredient = select.value;
    body[mode] = number;
    const result = await api("POST", `/api/recipes/${recipe.id}/scale`, body);
    if (!result.ok) {
      output.append(el("p", { class: "error-text", id: "scale-error", text: result.data.error || "Could not scale" }));
      return;
    }
    addScaledColumn(table, result.data.ingredients);
    output.append(el("p", { id: "scale-summary", text: `Scaled total flour: ${formatNumber(result.data.flour_total)} g.` }));
  });
  panel.append(form, output);
  return panel;
}

// ---------- editor (add / edit)
function renderNewRecipeButton() {
  const area = $("new-recipe-area");
  area.replaceChildren();
  if (state.user) {
    area.append(el("div", { class: "row" }, el("button", { type: "button", id: "new-recipe-button", text: "Add a recipe", onclick: () => openEditor(null) })));
  }
}

function ingredientRow(container, item) {
  const select = el("select", { "aria-label": "Ingredient", class: "ing-name" });
  select.append(el("option", { value: "", text: "Choose an ingredient" }));
  for (const ing of state.ingredients) select.append(el("option", { value: ing.name, text: ing.name }));
  select.value = item ? item.name : "";
  const grams = el("input", { type: "number", step: "any", "aria-label": "Grams", class: "ing-grams", placeholder: "Grams" });
  if (item) grams.value = String(item.grams);
  const row = el(
    "div",
    { class: "ing-row" },
    select,
    grams,
    el("button", { type: "button", class: "secondary", text: "Remove", onclick: () => row.remove() })
  );
  container.append(row);
}

function openEditor(recipe) {
  const section = $("editor");
  section.hidden = false;
  const rows = el("div", { id: "ingredient-rows" });
  const error = el("p", { id: "editor-error", class: "error-text", role: "alert" });
  const nameInput = el("input", { id: "recipe-name", name: "name", maxlength: "100" });
  const notesInput = el("textarea", { id: "recipe-notes", name: "notes", rows: "3" });
  nameInput.value = recipe ? recipe.name : "";
  notesInput.value = recipe ? recipe.notes : "";
  if (recipe) recipe.ingredients.forEach((item) => ingredientRow(rows, item));
  else ingredientRow(rows, null);

  const form = el(
    "form",
    { id: "recipe-form", onsubmit: (event) => saveRecipe(event, recipe, rows, nameInput, notesInput, error) },
    el("div", { class: "field" }, el("label", { for: "recipe-name", text: "Recipe name" }), nameInput),
    el("div", { class: "field" }, el("label", { for: "recipe-notes", text: "Notes" }), notesInput),
    el("h3", { text: "Ingredients (grams)" }),
    rows,
    el(
      "div",
      { class: "row" },
      el("button", { type: "button", id: "add-ingredient-button", class: "secondary", text: "Add ingredient", onclick: () => ingredientRow(rows, null) })
    ),
    error,
    el(
      "div",
      { class: "row" },
      el("button", { type: "submit", id: "save-recipe-button", text: "Save recipe" }),
      el("button", { type: "button", class: "secondary", text: "Cancel", onclick: closeEditor })
    )
  );
  section.replaceChildren(el("h2", { id: "editor-heading", text: recipe ? `Edit ${recipe.name}` : "Add a recipe" }), form);
  section.scrollIntoView({ behavior: "smooth" });
}

function closeEditor() {
  const section = $("editor");
  section.hidden = true;
  section.replaceChildren();
}

async function saveRecipe(event, recipe, rows, nameInput, notesInput, error) {
  event.preventDefault();
  error.textContent = "";
  const ingredients = Array.from(rows.children).map((row) => {
    const grams = row.querySelector(".ing-grams").value;
    return { name: row.querySelector(".ing-name").value, grams: grams === "" ? null : Number(grams) };
  });
  const body = { name: nameInput.value, notes: notesInput.value, ingredients };
  const result = recipe ? await api("PUT", `/api/recipes/${recipe.id}`, body) : await api("POST", "/api/recipes", body);
  if (!result.ok) {
    error.textContent = result.data.error || "Could not save the recipe";
    return;
  }
  closeEditor();
  setStatus(recipe ? "Recipe updated." : "Recipe added.");
  await loadRecipes();
  state.current = result.data;
  renderDetail(state.current);
}

// ---------- delete with confirmation
function confirmDelete(recipe) {
  $("modal-text").textContent = `This permanently deletes ${recipe.name}.`;
  $("modal-backdrop").hidden = false;
  const confirmButton = $("modal-confirm");
  const cancelButton = $("modal-cancel");
  cancelButton.focus();

  function cleanup() {
    $("modal-backdrop").hidden = true;
    confirmButton.onclick = null;
    cancelButton.onclick = null;
    document.removeEventListener("keydown", onKey);
  }
  function onKey(event) {
    if (event.key === "Escape") cleanup();
  }
  document.addEventListener("keydown", onKey);
  cancelButton.onclick = cleanup;
  confirmButton.onclick = async () => {
    cleanup();
    const result = await api("DELETE", `/api/recipes/${recipe.id}`);
    if (!result.ok) {
      setStatus(result.data.error || "Could not delete the recipe", true);
      return;
    }
    state.current = null;
    $("detail").hidden = true;
    $("detail").replaceChildren();
    setStatus(`Deleted ${recipe.name}.`);
    await loadRecipes();
  };
}

// ---------- start
async function init() {
  const [me, ingredients] = await Promise.all([api("GET", "/api/me"), api("GET", "/api/ingredients")]);
  state.user = me.ok ? me.data.user : null;
  state.ingredients = ingredients.ok ? ingredients.data.ingredients : [];
  renderAuth();
  setupCombobox();
  await loadRecipes();
}

init();

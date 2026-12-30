import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

// The other side sees in its messaging that a login account was created: the RH when the admin
// created it (as for a user created by the admin, function create-user), the admins when the RH
// created it. Best effort: never makes the creation fail.
// deno-lint-ignore no-explicit-any
async function notifyRole(supabaseAdmin: any, role: string, senderId: string, content: string): Promise<void> {
  try {
    const { data: rhUsers } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("role", role)
      .eq("status", "active");
    if (rhUsers && rhUsers.length > 0) {
      await supabaseAdmin.from("admin_chat_messages").insert(
        rhUsers.map((rh: { id: string }) => ({
          sender_id: senderId,
          receiver_id: rh.id,
          content,
          is_read: false,
        })),
      );
    }
  } catch (_notifErr) {
    // Notification is best-effort
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const supabaseAdmin = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { autoRefreshToken: false, persistSession: false } }
  );

  try {
    // 1. Vérifier que l'appelant est admin ou RH (19/11/2026 : le RH crée et active lui-même
    //    les comptes de ses employés, sans passer par l'admin)
    const token = req.headers.get("Authorization")?.replace("Bearer ", "") ?? "";
    const { data: { user: caller } } = await supabaseAdmin.auth.getUser(token);
    if (!caller) {
      return new Response(
        JSON.stringify({ error: "Non authentifié" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Le rôle vient de la table users : user_metadata est modifiable par l'utilisateur lui-même
    // (30/12/2026), il ne donne jamais de droits
    const { data: callerProfile } = await supabaseAdmin
      .from("users")
      .select("role")
      .eq("id", caller.id)
      .maybeSingle();
    const callerRole: string = callerProfile?.role ?? "";

    if (callerRole !== "admin" && callerRole !== "rh") {
      return new Response(
        JSON.stringify({ error: "Accès refusé — Admin ou RH uniquement" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    const byRh = callerRole === "rh";
    const byLabel = byRh ? "le RH" : "l'Admin";

    const { employee_id, email, password, assigned_route_ids, assistance_gp } = await req.json();

    if (!employee_id) throw new Error("employee_id requis");
    if (!password) throw new Error("Mot de passe requis");

    // 2. Récupérer l'employé (en attente de compte ; ou chauffeur activé sans connexion par le
    //    RH, 20261120100000 : il peut recevoir plus tard un vrai compte, qui reprend son profil)
    const { data: employee, error: fetchError } = await supabaseAdmin
      .from("employees")
      .select("*")
      .eq("id", employee_id)
      .in("account_status", ["pending", "active"])
      .maybeSingle();

    if (fetchError || !employee) throw new Error("Employé introuvable ou compte déjà créé");
    if (employee.account_status === "active") {
      const { data: current } = employee.auth_user_id
        ? await supabaseAdmin.auth.admin.getUserById(employee.auth_user_id)
        : { data: null };
      if (current?.user?.app_metadata?.driver_profile !== true) {
        throw new Error("Employé introuvable ou compte déjà créé");
      }
    }

    // Le RH n'active pas un compte administrateur : seul un admin donne ces droits
    if (byRh && employee.role === "admin") {
      return new Response(
        JSON.stringify({ error: "Seul un administrateur peut activer un compte administrateur" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // 3. Déterminer l'email du compte
    const accountEmail = email || employee.professional_email || employee.personal_email;
    if (!accountEmail) throw new Error("Email requis pour créer le compte");

    // 3b. Chauffeur qui a un profil sans connexion (migration 20261110100000) : le vrai compte
    // reprend ce profil (même identifiant) au lieu d'en créer un second — pas de chauffeur en
    // double, les départs déjà affectés restent à ce chauffeur.
    if (employee.auth_user_id) {
      const { data: existing } = await supabaseAdmin.auth.admin.getUserById(employee.auth_user_id);
      if (existing?.user?.app_metadata?.driver_profile === true) {
        const profileId = employee.auth_user_id as string;
        const { error: upgradeError } = await supabaseAdmin.auth.admin.updateUserById(profileId, {
          email: accountEmail,
          password,
          email_confirm: true,
          ban_duration: "none",
          app_metadata: {
            role: employee.role,
            provider: "email",
            providers: ["email"],
            driver_profile: false,
          },
          user_metadata: {
            employee_id: employee.id,
            first_name: employee.first_name,
            last_name: employee.last_name,
            role: employee.role,
          },
        });
        if (upgradeError) throw new Error(upgradeError.message);

        const now = new Date().toISOString();
        const { error: profileError } = await supabaseAdmin
          .from("users")
          .update({
            email:         accountEmail,
            status:        "active",
            is_active:     true,
            assistance_gp: assistance_gp === true,
            updated_at:    now,
          })
          .eq("id", profileId);
        if (profileError) throw new Error(profileError.message);

        const { error: employeeError } = await supabaseAdmin
          .from("employees")
          .update({
            account_status:     "active",
            account_created_at: now,
            account_created_by: caller.id,
            professional_email: accountEmail,
            updated_at:         now,
            ...(assigned_route_ids !== undefined ? { assigned_route_ids: Array.isArray(assigned_route_ids) && assigned_route_ids.length > 0 ? assigned_route_ids : [] } : {}),
          })
          .eq("id", employee_id);
        if (employeeError) throw employeeError;

        await supabaseAdmin.from("activity_logs").insert({
          user_id:     caller.id,
          target_id:   employee_id,
          target_type: "employee",
          action:      "account_created_by_admin",
          description: `Compte créé par ${byLabel} pour ${employee.first_name} ${employee.last_name} (${employee.role}) — Email : ${accountEmail} (profil chauffeur repris)`,
          new_values:  { email: accountEmail, auth_user_id: profileId },
        });

        await notifyRole(
          supabaseAdmin,
          byRh ? "admin" : "rh",
          caller.id,
          `Compte de connexion créé par ${byLabel} : ${employee.first_name ?? ""} ${employee.last_name ?? ""} (${employee.role}) — ${accountEmail}`,
        );

        return new Response(
          JSON.stringify({
            success: true,
            message: `Compte créé pour ${employee.first_name} ${employee.last_name}`,
            auth_uid: profileId,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    // 4. Créer le compte Auth Supabase — ou adopter un compte orphelin existant
    let authUid: string;
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email: accountEmail,
      password,
      email_confirm: true,
      app_metadata: {
        role: employee.role,
        provider: "email",
        providers: ["email"],
      },
      user_metadata: {
        employee_id: employee.id,
        first_name: employee.first_name,
        last_name: employee.last_name,
        role: employee.role,
      },
    });

    if (authError) {
      const msg = authError.message.toLowerCase();
      if (msg.includes("already") || msg.includes("registered") || msg.includes("exists") || msg.includes("in use")) {
        // Email already exists in Auth — check if it's an orphan (no public.users row)
        // Use the fast RPC lookup instead of paginating through all auth users
        const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("get_auth_user_id_by_email", { p_email: accountEmail });
        let existingUser: { id: string } | null = null;
        if (!rpcError && rpcData && rpcData.length > 0) {
          existingUser = { id: rpcData[0].id as string };
        }

        if (existingUser) {
          // Check for an existing profile — refuse if the orphan already has one
          const { data: existingProfile } = await supabaseAdmin
            .from("users")
            .select("id")
            .eq("id", existingUser.id)
            .maybeSingle();

          if (existingProfile) {
            throw new Error("Cette adresse e-mail est déjà utilisée par un autre compte");
          }

          // Adopt the orphan: update password + metadata
          const { error: updateAuthError } = await supabaseAdmin.auth.admin.updateUserById(existingUser.id, {
            password,
            email_confirm: true,
            app_metadata: {
              role: employee.role,
              provider: "email",
              providers: ["email"],
            },
            user_metadata: {
              employee_id: employee.id,
              first_name: employee.first_name,
              last_name: employee.last_name,
              role: employee.role,
            },
          });
          if (updateAuthError) throw updateAuthError;
          authUid = existingUser.id;
        } else {
          throw new Error(authError.message);
        }
      } else {
        throw new Error(authError.message);
      }
    } else {
      authUid = authData.user.id;
    }

    // 5. Insérer le profil dans users (nécessaire pour fetchProfile et toute la session auth)
    const fullName = `${employee.first_name ?? ""} ${employee.last_name ?? ""}`.trim();

    const { error: usersInsertError } = await supabaseAdmin.from("users").insert({
      id:            authUid,
      email:         accountEmail,
      full_name:     fullName,
      first_name:    employee.first_name,
      last_name:     employee.last_name,
      phone:         employee.phone ?? null,
      role:          employee.role,
      assistance_gp: assistance_gp === true,
      company_id:    employee.company_id ?? null,
      station_id:    employee.station_id ?? null,
      employee_id:   employee.employee_id ?? null,
      gender:        employee.gender ?? null,
      hire_date:     employee.hire_date ?? null,
      contract_type: employee.contract_type ?? null,
      salary:        employee.salary ?? null,
      daily_rate:    employee.daily_rate ?? null,
      cnps_number:   employee.cnps_number ?? null,
      children_count:  employee.children_count ?? 0,
      marital_status:  employee.marital_status ?? null,
      bus_id:          employee.bus_id ?? null,
      license_number:  employee.license_number ?? null,
      license_expiry:  employee.license_expiry ?? null,
      license_category: employee.license_category ?? null,
      assigned_route_id: employee.assigned_route_id ?? null,
      avatar_url:    employee.avatar_url ?? null,
      status:        "active",
      is_active:     true,
      is_self_registered: false,
      created_by:    caller.id,
    });

    if (usersInsertError) {
      // Rollback : supprimer le compte Auth si l'insert échoue
      await supabaseAdmin.auth.admin.deleteUser(authUid);
      throw new Error(usersInsertError.message ?? usersInsertError.details ?? JSON.stringify(usersInsertError));
    }

    // 6. Lier le compte Auth à l'employé et passer en actif
    const { error: updateError } = await supabaseAdmin
      .from("employees")
      .update({
        auth_user_id:       authUid,
        account_status:     "active",
        account_created_at: new Date().toISOString(),
        account_created_by: caller.id,
        professional_email: accountEmail,
        updated_at:         new Date().toISOString(),
        ...(assigned_route_ids !== undefined ? { assigned_route_ids: Array.isArray(assigned_route_ids) && assigned_route_ids.length > 0 ? assigned_route_ids : [] } : {}),
      })
      .eq("id", employee_id);

    if (updateError) {
      // Rollback complet
      await supabaseAdmin.from("users").delete().eq("id", authUid);
      await supabaseAdmin.auth.admin.deleteUser(authUid);
      throw updateError;
    }

    // 7. Logger
    await supabaseAdmin.from("activity_logs").insert({
      user_id:     caller.id,
      target_id:   employee_id,
      target_type: "employee",
      action:      "account_created_by_admin",
      description: `Compte créé par ${byLabel} pour ${employee.first_name} ${employee.last_name} (${employee.role}) — Email : ${accountEmail}`,
      new_values:  { email: accountEmail, auth_user_id: authUid },
    });

    await notifyRole(
      supabaseAdmin,
      byRh ? "admin" : "rh",
      caller.id,
      `Compte de connexion créé par ${byLabel} : ${employee.first_name ?? ""} ${employee.last_name ?? ""} (${employee.role}) — ${accountEmail}`,
    );

    return new Response(
      JSON.stringify({
        success: true,
        message: `Compte créé pour ${employee.first_name} ${employee.last_name}`,
        auth_uid: authUid,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ error: message }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});

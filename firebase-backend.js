/**
 * Agrov Kisan Mart — Firebase Web SDK v11 Modular Cloud Backend
 * Handles Customer Authentication (Google, Email/Password, Guest Anonymous),
 * Customer Profile Persistence (`customers/{uid}`), Store & Receipt Settings (`stores/{storeId}`),
 * Product Catalog (`products/{productId}`), Animated Orders & Tracking (`orders/{orderId}`),
 * Pucca Receipts (`receipts/{receiptId}`), Support Queries (`supportQueries/{queryId}`),
 * and Custom Crop Q&A (`qaTopics/{topicId}`).
 *
 * Works seamlessly offline via localStorage when Firebase keys are not yet configured,
 * and syncs automatically to Cloud Firestore when configured!
 */

const DEFAULT_FIREBASE_CONFIG = {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};

function loadRuntimeFirebaseConfig() {
  try {
    const stored = localStorage.getItem("AGROV_FIREBASE_CONFIG");
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && parsed.apiKey && parsed.projectId) return parsed;
    }
  } catch (e) {}
  if (typeof window !== "undefined" && window.AGROV_FIREBASE_CONFIG && window.AGROV_FIREBASE_CONFIG.apiKey) {
    return window.AGROV_FIREBASE_CONFIG;
  }
  return DEFAULT_FIREBASE_CONFIG;
}

class AgrovFirebaseEngine {
  constructor() {
    this.app = null;
    this.auth = null;
    this.db = null;
    this.sdk = null;
    this.user = null;
    this.configured = false;
    this.ready = false;
    this.listeners = new Set();
  }

  onStatusChange(cb) {
    if (typeof cb === "function") this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  _notify() {
    const status = this.getStatus();
    this.listeners.forEach(fn => {
      try { fn(status); } catch (e) {}
    });
  }

  getStatus() {
    return {
      configured: this.configured,
      ready: this.ready,
      uid: this.user ? this.user.uid : null,
      email: this.user ? this.user.email : null,
      isAnonymous: this.user ? !!this.user.isAnonymous : true,
      projectId: loadRuntimeFirebaseConfig().projectId || ""
    };
  }

  async init(customConfig) {
    if (customConfig && customConfig.apiKey && customConfig.projectId) {
      try { localStorage.setItem("AGROV_FIREBASE_CONFIG", JSON.stringify(customConfig)); } catch (e) {}
    }
    const cfg = customConfig || loadRuntimeFirebaseConfig();
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
      this.configured = false;
      this.ready = false;
      this._notify();
      return false;
    }

    try {
      const [appMod, authMod, fsMod] = await Promise.all([
        import("https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js"),
        import("https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js"),
        import("https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js")
      ]);
      this.sdk = { ...appMod, ...authMod, ...fsMod };
      const existingApps = appMod.getApps ? appMod.getApps() : [];
      this.app = existingApps.length ? existingApps[0] : appMod.initializeApp(cfg);
      this.auth = authMod.getAuth(this.app);
      this.db = fsMod.getFirestore(this.app);
      this.configured = true;

      authMod.onAuthStateChanged(this.auth, async (u) => {
        this.user = u || null;
        this.ready = true;
        if (u) {
          await this.syncLocalSnapshotToCloud(u.uid);
        }
        this._notify();
      });

      if (!this.auth.currentUser) {
        try {
          await authMod.signInAnonymously(this.auth);
        } catch (anonErr) {
          this.ready = true;
          this._notify();
        }
      }
      return true;
    } catch (err) {
      console.warn("[AgrovFirebase] Running in local offline mode:", err && err.message ? err.message : err);
      this.ready = false;
      this._notify();
      return false;
    }
  }

  async ensureAuthUid() {
    if (!this.configured || !this.auth || !this.sdk) return null;
    if (this.auth.currentUser) return this.auth.currentUser.uid;
    try {
      const cred = await this.sdk.signInAnonymously(this.auth);
      this.user = cred.user;
      return cred.user.uid;
    } catch (e) {
      return null;
    }
  }

  async registerCustomerWithEmail(email, password, profileData = {}) {
    if (!this.configured || !this.auth || !this.sdk) {
      throw new Error("Firebase project config is not connected yet. Saved locally in browser.");
    }
    const cred = await this.sdk.createUserWithEmailAndPassword(this.auth, email, password);
    this.user = cred.user;
    await this.saveCustomerProfile({
      ...profileData,
      email: cred.user.email || email,
      role: "customer"
    });
    this._notify();
    return cred.user;
  }

  async signInCustomerWithEmail(email, password) {
    if (!this.configured || !this.auth || !this.sdk) {
      throw new Error("Firebase project config is not connected yet.");
    }
    const cred = await this.sdk.signInWithEmailAndPassword(this.auth, email, password);
    this.user = cred.user;
    const cloudProfile = await this.fetchCustomerProfile(cred.user.uid);
    this._notify();
    return { user: cred.user, profile: cloudProfile };
  }

  async signInWithGoogle() {
    if (!this.configured || !this.auth || !this.sdk) {
      throw new Error("Firebase project config is not connected yet.");
    }
    const provider = new this.sdk.GoogleAuthProvider();
    const cred = await this.sdk.signInWithPopup(this.auth, provider);
    this.user = cred.user;
    await this.saveCustomerProfile({
      name: cred.user.displayName || "Agrov Customer",
      email: cred.user.email || "",
      avatar: cred.user.photoURL || null,
      role: "customer"
    });
    this._notify();
    return cred.user;
  }

  async signOutCustomer() {
    if (!this.configured || !this.auth || !this.sdk) return;
    await this.sdk.signOut(this.auth);
    this.user = null;
    this._notify();
  }

  async saveCustomerProfile(profile) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk) return false;
    const { doc, getDoc, setDoc, serverTimestamp } = this.sdk;
    const ref = doc(this.db, "customers", uid);
    const existing = await getDoc(ref);
    const clean = {
      name: String(profile.name || "किसान भाई").slice(0, 100),
      role: "customer",
      updatedAt: serverTimestamp()
    };
    if (!existing.exists()) {
      clean.createdAt = serverTimestamp();
    }
    const phoneStr = String(profile.phone || "").trim().slice(0, 20);
    if (phoneStr.length >= 7) clean.phone = phoneStr;
    const emailStr = String(profile.email || "").trim().slice(0, 120);
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailStr)) clean.email = emailStr;
    if (profile.address) clean.address = String(profile.address).slice(0, 300);
    if (profile.mapLocation) clean.mapLocation = String(profile.mapLocation).slice(0, 120);
    if (profile.coords) clean.coords = String(profile.coords).slice(0, 60);
    if (Array.isArray(profile.wishlist)) clean.wishlist = profile.wishlist.slice(0, 100);
    if (typeof profile.avatar === "string" && !profile.avatar.startsWith("data:") && profile.avatar.length <= 500) {
      clean.avatar = profile.avatar;
    }
    await setDoc(ref, clean, { merge: true });
    return true;
  }

  async fetchCustomerProfile(uidOverride) {
    const uid = uidOverride || (this.user && this.user.uid);
    if (!uid || !this.db || !this.sdk) return null;
    const { doc, getDoc } = this.sdk;
    const snap = await getDoc(doc(this.db, "customers", uid));
    return snap.exists() ? snap.data() : null;
  }

  async saveStoreAndReceiptsConfig(storeProfile, receiptSettings) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk) return false;
    const { doc, getDoc, setDoc, serverTimestamp } = this.sdk;
    const storeId = String(storeProfile.locationCode || "AGROV-MAIN-STORE").replace(/[^a-zA-Z0-9_-]/g, "_");
    const ref = doc(this.db, "stores", storeId);
    const existing = await getDoc(ref);
    const payload = {
      ownerUid: uid,
      storeName: String(storeProfile.storeName || "युवा किसान एग्रो भंडार").slice(0, 120),
      ownerName: String(storeProfile.ownerName || "चौधरी महेश सिंह").slice(0, 100),
      licenseNo: String(storeProfile.licenseNo || "UP-AGRO-2026-8841").slice(0, 60),
      locationCode: String(storeProfile.locationCode || "AGROV-BL27-HSNBAD").slice(0, 60),
      address: String(storeProfile.address || "हुसैनाबाद बाज़ार, बलिया").slice(0, 300),
      phone: String(storeProfile.phone || "+91 98765 43210").slice(0, 20),
      rating: Number(storeProfile.rating || 4.9),
      receiptSettings: receiptSettings || {},
      updatedAt: serverTimestamp()
    };
    if (!existing.exists()) payload.createdAt = serverTimestamp();
    await setDoc(ref, payload, { merge: true });
    return true;
  }

  async saveProduct(prod) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk || !prod || !prod.id) return false;
    const { doc, getDoc, setDoc, serverTimestamp } = this.sdk;
    const ref = doc(this.db, "products", String(prod.id));
    const existing = await getDoc(ref);
    const safeImg = (typeof prod.image === "string" && !prod.image.startsWith("data:") && prod.image.length <= 500)
      ? prod.image
      : "agrov-farm-tools.jpg";
    const price = Math.max(1, Number(prod.price || 100));
    const mrp = Math.max(price, Number(prod.mrp || price));
    const payload = {
      ...prod,
      image: safeImg,
      ownerUid: uid,
      price,
      mrp,
      inStock: true,
      updatedAt: serverTimestamp()
    };
    if (!existing.exists()) payload.createdAt = serverTimestamp();
    await setDoc(ref, payload, { merge: true });
    return true;
  }

  async saveOrder(order) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk || !order || !order.id) return false;
    const { doc, getDoc, setDoc, serverTimestamp } = this.sdk;
    const ref = doc(this.db, "orders", String(order.id));
    const existing = await getDoc(ref);
    const payload = {
      ...order,
      customerUid: uid,
      storeOwnerUid: order.storeOwnerUid || uid,
      status: existing.exists() ? (order.status || "confirmed") : "confirmed",
      updatedAt: serverTimestamp()
    };
    if (!existing.exists()) payload.createdAt = serverTimestamp();
    await setDoc(ref, payload, { merge: true });
    return true;
  }

  async saveReceipt(receipt) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk || !receipt || !receipt.id) return false;
    const { doc, getDoc, setDoc, serverTimestamp } = this.sdk;
    const ref = doc(this.db, "receipts", String(receipt.id));
    const existing = await getDoc(ref);
    if (existing.exists()) return true; // Receipts are immutable once issued per security rules
    await setDoc(ref, {
      id: String(receipt.id),
      customerUid: uid,
      storeOwnerUid: uid,
      storeName: String(receipt.storeName || "युवा किसान एग्रो भंडार").slice(0, 120),
      licenseNo: String(receipt.licenseNo || "UP-AGRO-2026-8841").slice(0, 60),
      customer: String(receipt.customer || "किसान भाई (बलिया)").slice(0, 120),
      category: String(receipt.category || "daal"),
      itemSold: String(receipt.itemSold || "कृषि उत्पाद").slice(0, 250),
      amount: Math.max(1, Number(receipt.amount || 100)),
      guarantee: String(receipt.guarantee || "100% शुद्धता गारंटी").slice(0, 300),
      date: String(receipt.date || new Date().toLocaleDateString("en-IN")).slice(0, 40),
      createdAt: serverTimestamp()
    });
    return true;
  }

  async saveSupportQuery(queryObj) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk) return false;
    const { collection, addDoc, serverTimestamp } = this.sdk;
    await addDoc(collection(this.db, "supportQueries"), {
      ...queryObj,
      customerUid: uid,
      createdAt: serverTimestamp()
    });
    return true;
  }

  async saveCustomQaTopic(topic) {
    const uid = await this.ensureAuthUid();
    if (!uid || !this.db || !this.sdk || !topic || !topic.id) return false;
    const { doc, setDoc, serverTimestamp } = this.sdk;
    await setDoc(doc(this.db, "qaTopics", String(topic.id)), {
      ...topic,
      authorUid: uid,
      updatedAt: serverTimestamp()
    }, { merge: true });
    return true;
  }

  async syncLocalSnapshotToCloud(uid) {
    if (!uid || !this.db || !this.sdk) return;
    try {
      const readLS = (k) => {
        const raw = localStorage.getItem("AGROV_" + k);
        return raw ? JSON.parse(raw) : null;
      };
      const pub = readLS("publicProfile");
      const wish = readLS("wishlist") || [];
      if (pub) await this.saveCustomerProfile({ ...pub, wishlist: wish });
      const sp = readLS("storeProfile");
      const rs = readLS("receiptSettings");
      if (sp) await this.saveStoreAndReceiptsConfig(sp, rs);
      const ord = readLS("lastOrder");
      if (ord && ord.id) await this.saveOrder(ord);
    } catch (e) {}
  }

  // Mirror helper called cleanly from AgrovBackend.save(key, val)
  mirrorKey(key, val) {
    if (!this.configured || !this.ready) return;
    if (key === "publicProfile" || key === "wishlist") {
      try {
        const prof = JSON.parse(localStorage.getItem("AGROV_publicProfile") || "{}");
        const wish = JSON.parse(localStorage.getItem("AGROV_wishlist") || "[]");
        this.saveCustomerProfile({ ...prof, wishlist: wish });
      } catch (e) {}
    } else if (key === "storeProfile" || key === "receiptSettings") {
      try {
        const sp = JSON.parse(localStorage.getItem("AGROV_storeProfile") || "{}");
        const rs = JSON.parse(localStorage.getItem("AGROV_receiptSettings") || "{}");
        this.saveStoreAndReceiptsConfig(sp, rs);
      } catch (e) {}
    } else if (key === "lastOrder" && val && val.id) {
      this.saveOrder(val);
    } else if (key === "receipts" && Array.isArray(val) && val[0]) {
      this.saveReceipt(val[0]);
    } else if (key === "products" && Array.isArray(val) && val[0]) {
      this.saveProduct(val[0]);
    }
  }
}

if (typeof window !== "undefined") {
  window.AgrovFirebase = new AgrovFirebaseEngine();
  window.AgrovFirebase.init();
}

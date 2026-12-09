/* ==========================================================================
   КЛЮЧИ FIREBASE  —  сюда вставляется конфиг из консоли Firebase.

   Пока здесь null, кабинет работает как раньше: записи только на этом
   устройстве, никаких запросов в интернет.

   Как получить конфиг — в файле «КАК-ПОДКЛЮЧИТЬ-СИНХРОНИЗАЦИЮ.md».
   Замени null на объект целиком, вместе с фигурными скобками:

   window.FIREBASE_CONFIG = {
     apiKey: "AIza...",
     authDomain: "kabinet-1234.firebaseapp.com",
     projectId: "kabinet-1234",
     storageBucket: "kabinet-1234.appspot.com",
     messagingSenderId: "123456789",
     appId: "1:123456789:web:abcdef"
   };

   Эти ключи не секретные: они лишь говорят, к какому проекту обращаться.
   Данные защищает не ключ, а правила доступа (firestore.rules) — они не
   пускают никого, кроме владельца аккаунта.
   ========================================================================== */

window.FIREBASE_CONFIG = {
  apiKey: "AIzaSyCyZsQfWT2A9k59l14b8SkHwqpXdzeZmkQ",
  authDomain: "kabinet-bcd01.firebaseapp.com",
  projectId: "kabinet-bcd01",
  storageBucket: "kabinet-bcd01.firebasestorage.app",
  messagingSenderId: "428822859287",
  appId: "1:428822859287:web:8bc6d016372f1d8b9e5652",
  measurementId: "G-Q7LH4ZFBTG"
};

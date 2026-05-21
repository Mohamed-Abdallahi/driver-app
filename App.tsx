import { StatusBar } from "expo-status-bar";
import * as Location from "expo-location";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import MapView, { Marker, Region } from "react-native-maps";
import { io, Socket } from "socket.io-client";

type Coordinate = {
  lat: number;
  lng: number;
};

type IncomingRide = {
  tripId: string;
  pickupLocation: Coordinate;
  dropoffLocation: Coordinate;
  status: string;
};

type TripStatusUpdate = {
  tripId?: string;
  status?: string;
};

type LoginResponse = {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    email: string;
    role: "RIDER" | "DRIVER" | "ADMIN";
  };
};

const BACKEND_ORIGIN = (
  process.env.EXPO_PUBLIC_BACKEND_URL || "http://192.168.11.108:5002"
).replace(/\/$/, "");
const LOCATION_UPDATE_INTERVAL_MS = 8000;

const initialRegion: Region = {
  latitude: 18.0735,
  longitude: -15.9582,
  latitudeDelta: 0.06,
  longitudeDelta: 0.06,
};

export default function App() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [driverName, setDriverName] = useState("Driver");
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  const [isConnecting, setIsConnecting] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [statusLabel, setStatusLabel] = useState("Offline");
  const [driverLocation, setDriverLocation] = useState<Coordinate | null>(null);
  const [region, setRegion] = useState<Region>(initialRegion);
  const [rideQueue, setRideQueue] = useState<IncomingRide[]>([]);

  const socketRef = useRef<Socket | null>(null);
  const locationIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );

  const activeRide = rideQueue[0] ?? null;
  const isAuthenticated = Boolean(authToken);

  const pickupCoordinate = useMemo(
    () =>
      activeRide
        ? {
            latitude: activeRide.pickupLocation.lat,
            longitude: activeRide.pickupLocation.lng,
          }
        : null,
    [activeRide],
  );

  const dropoffCoordinate = useMemo(
    () =>
      activeRide
        ? {
            latitude: activeRide.dropoffLocation.lat,
            longitude: activeRide.dropoffLocation.lng,
          }
        : null,
    [activeRide],
  );

  const stopLocationUpdates = useCallback(() => {
    if (locationIntervalRef.current) {
      clearInterval(locationIntervalRef.current);
      locationIntervalRef.current = null;
    }
  }, []);

  const pushUniqueRide = useCallback((ride: IncomingRide) => {
    setRideQueue((prev) => {
      if (prev.some((item) => item.tripId === ride.tripId)) {
        return prev;
      }
      return [ride, ...prev];
    });
  }, []);

  const removeRide = useCallback((tripId: string) => {
    setRideQueue((prev) => prev.filter((item) => item.tripId !== tripId));
  }, []);

  const requestAndSetCurrentLocation = useCallback(async () => {
    const permission = await Location.requestForegroundPermissionsAsync();
    if (permission.status !== "granted") {
      throw new Error("Location permission is required to receive rides.");
    }

    const current = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    const next = {
      lat: current.coords.latitude,
      lng: current.coords.longitude,
    };

    setDriverLocation(next);
    setRegion((prev) => ({
      ...prev,
      latitude: next.lat,
      longitude: next.lng,
    }));

    return next;
  }, []);

  const disconnectSocket = useCallback(() => {
    stopLocationUpdates();

    if (socketRef.current) {
      socketRef.current.removeAllListeners();
      socketRef.current.disconnect();
      socketRef.current = null;
    }

    setIsConnected(false);
    setStatusLabel("Offline");
  }, [stopLocationUpdates]);

  const connectSocket = useCallback(async () => {
    if (!authToken.trim()) {
      Alert.alert("Not logged in", "Login first to connect as driver.");
      return;
    }

    setIsConnecting(true);

    try {
      const nextLocation = await requestAndSetCurrentLocation();

      const socket = io(BACKEND_ORIGIN, {
        transports: ["websocket"],
        auth: {
          token: authToken.trim(),
        },
      });

      socketRef.current = socket;

      socket.on("connect", () => {
        setIsConnected(true);
        setStatusLabel("Connected");
      });

      socket.on("disconnect", () => {
        setIsConnected(false);
        setStatusLabel("Disconnected");
        stopLocationUpdates();
      });

      socket.on("connect_error", (error: Error) => {
        setStatusLabel("Connection failed");
        Alert.alert(
          "Socket error",
          error.message || "Unable to connect to backend socket.",
        );
      });

      socket.on("ride_assigned", (payload: IncomingRide) => {
        pushUniqueRide(payload);
        setStatusLabel("New ride request");
      });

      socket.on("ride_cancelled", (payload: { tripId: string }) => {
        removeRide(payload.tripId);
      });

      socket.on("trip_status_update", (payload: TripStatusUpdate) => {
        if (payload.status === "ASSIGNED" && payload.tripId) {
          removeRide(payload.tripId);
          setStatusLabel("Ride accepted");
          return;
        }

        if (payload.status === "ONLINE") {
          setStatusLabel("Online and waiting");
          return;
        }

        if (payload.status === "OFFLINE") {
          setStatusLabel("Offline");
          return;
        }

        if (payload.status) {
          setStatusLabel(payload.status);
        }
      });

      socket.emit("go_online");
      socket.emit("update_location", nextLocation);
      setStatusLabel("Online and waiting");

      locationIntervalRef.current = setInterval(async () => {
        try {
          const current = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });
          const payload = {
            lat: current.coords.latitude,
            lng: current.coords.longitude,
          };

          setDriverLocation(payload);
          socket.emit("update_location", payload);
        } catch {
          setStatusLabel("Location refresh failed");
        }
      }, LOCATION_UPDATE_INTERVAL_MS);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unable to initialize driver location.";
      Alert.alert("Setup error", message);
    } finally {
      setIsConnecting(false);
    }
  }, [
    authToken,
    pushUniqueRide,
    removeRide,
    requestAndSetCurrentLocation,
    stopLocationUpdates,
  ]);

  const onLogin = useCallback(async () => {
    if (!email.trim() || !password.trim()) {
      Alert.alert("Missing fields", "Email and password are required.");
      return;
    }

    setIsLoggingIn(true);

    try {
      const response = await fetch(`${BACKEND_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          password,
        }),
      });

      const body = (await response.json()) as Partial<LoginResponse> & {
        message?: string;
      };

      if (!response.ok) {
        throw new Error(body.message || "Login failed.");
      }

      if (!body.user || body.user.role !== "DRIVER") {
        throw new Error("This account is not a DRIVER account.");
      }

      if (!body.accessToken) {
        throw new Error("No access token returned from backend.");
      }

      setAuthToken(body.accessToken);
      setDriverName(body.user.name || "Driver");
      setStatusLabel("Logged in");
      Alert.alert("Welcome", `Logged in as ${body.user.name}`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to login.";
      Alert.alert("Login error", message);
    } finally {
      setIsLoggingIn(false);
    }
  }, [email, password]);

  const onLogout = useCallback(() => {
    disconnectSocket();
    setAuthToken("");
    setRideQueue([]);
    setPassword("");
  }, [disconnectSocket]);

  const onAcceptRide = useCallback(() => {
    if (!activeRide || !socketRef.current) {
      return;
    }

    socketRef.current.emit("accept_ride", { tripId: activeRide.tripId });
    setStatusLabel("Accepting ride...");
  }, [activeRide]);

  const onDeclineRide = useCallback(() => {
    if (!activeRide || !socketRef.current) {
      return;
    }

    socketRef.current.emit("reject_ride", { tripId: activeRide.tripId });
    removeRide(activeRide.tripId);
    setStatusLabel("Ride declined");
  }, [activeRide, removeRide]);

  useEffect(() => {
    return () => {
      disconnectSocket();
    };
  }, [disconnectSocket]);

  if (!isAuthenticated) {
    return (
      <SafeAreaView style={styles.loginContainer}>
        <StatusBar style="dark" />

        <View style={styles.loginCard}>
          <Text style={styles.loginEyebrow}>Mauri Ride</Text>
          <Text style={styles.loginTitle}>Driver Login</Text>
          <Text style={styles.loginSubtitle}>
            Sign in with your driver credentials.
          </Text>

          <TextInput
            value={email}
            onChangeText={setEmail}
            placeholder="Driver email"
            placeholderTextColor="#64748b"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.loginInput}
          />

          <TextInput
            value={password}
            onChangeText={setPassword}
            placeholder="Password"
            placeholderTextColor="#64748b"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.loginInput}
          />

          <TouchableOpacity
            activeOpacity={0.9}
            onPress={onLogin}
            disabled={isLoggingIn}
            style={[styles.loginButton, isLoggingIn && styles.buttonDisabled]}
          >
            {isLoggingIn ? (
              <ActivityIndicator color="#f8fafc" />
            ) : (
              <Text style={styles.loginButtonText}>Login</Text>
            )}
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />

      <MapView region={region} style={styles.map}>
        {driverLocation ? (
          <Marker
            coordinate={{
              latitude: driverLocation.lat,
              longitude: driverLocation.lng,
            }}
            title="You"
            description="Driver location"
            pinColor="#f59e0b"
          />
        ) : null}

        {pickupCoordinate ? (
          <Marker
            coordinate={pickupCoordinate}
            title="Pickup"
            description={activeRide?.tripId}
          />
        ) : null}

        {dropoffCoordinate ? (
          <Marker
            coordinate={dropoffCoordinate}
            title="Dropoff"
            pinColor="#ef4444"
          />
        ) : null}
      </MapView>

      <View style={styles.overlayTop}>
        <Text style={styles.title}>Dispatch • {driverName}</Text>
        <Text style={styles.subtitle}>{statusLabel}</Text>
      </View>

      <View style={styles.panel}>
        <Text style={styles.panelTitle}>Connection</Text>
        <Text style={styles.helpText}>
          Go online to receive ride requests from riders.
        </Text>

        <View style={styles.row}>
          <TouchableOpacity
            disabled={isConnecting || isConnected}
            onPress={connectSocket}
            activeOpacity={0.9}
            style={[
              styles.primaryButton,
              (isConnecting || isConnected) && styles.buttonDisabled,
            ]}
          >
            {isConnecting ? (
              <ActivityIndicator color="#ffffff" />
            ) : (
              <Text style={styles.primaryButtonText}>Go online</Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            onPress={disconnectSocket}
            activeOpacity={0.9}
            style={[
              styles.secondaryButton,
              !isConnected && styles.buttonDisabled,
            ]}
            disabled={!isConnected}
          >
            <Text style={styles.secondaryButtonText}>Go offline</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          onPress={onLogout}
          activeOpacity={0.9}
          style={styles.logoutButton}
        >
          <Text style={styles.logoutButtonText}>Logout</Text>
        </TouchableOpacity>

        <View style={styles.separator} />

        <Text style={styles.panelTitle}>Incoming rides</Text>
        <Text style={styles.queueText}>Queue: {rideQueue.length}</Text>

        {activeRide ? (
          <View style={styles.rideCard}>
            <Text style={styles.rideId}>
              Trip {activeRide.tripId.slice(0, 8)}
            </Text>
            <Text style={styles.rideLine}>
              Pickup: {activeRide.pickupLocation.lat.toFixed(5)},{" "}
              {activeRide.pickupLocation.lng.toFixed(5)}
            </Text>
            <Text style={styles.rideLine}>
              Dropoff: {activeRide.dropoffLocation.lat.toFixed(5)},{" "}
              {activeRide.dropoffLocation.lng.toFixed(5)}
            </Text>

            <View style={styles.row}>
              <TouchableOpacity
                onPress={onDeclineRide}
                activeOpacity={0.9}
                style={styles.declineButton}
              >
                <Text style={styles.declineButtonText}>Decline</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={onAcceptRide}
                activeOpacity={0.9}
                style={styles.acceptButton}
              >
                <Text style={styles.acceptButtonText}>Accept</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <View style={styles.emptyState}>
            <Text style={styles.emptyStateText}>
              Waiting for rider requests...
            </Text>
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  loginContainer: {
    flex: 1,
    backgroundColor: "#f8fafc",
    justifyContent: "center",
    paddingHorizontal: 18,
  },
  loginCard: {
    backgroundColor: "#ffffff",
    borderRadius: 22,
    borderWidth: 1,
    borderColor: "#e2e8f0",
    padding: 18,
    shadowColor: "#0f172a",
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.08,
    shadowRadius: 14,
    elevation: 4,
  },
  loginEyebrow: {
    color: "#334155",
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 1,
  },
  loginTitle: {
    marginTop: 4,
    color: "#0f172a",
    fontSize: 29,
    fontWeight: "800",
  },
  loginSubtitle: {
    marginTop: 6,
    marginBottom: 14,
    color: "#64748b",
    fontSize: 14,
    fontWeight: "500",
  },
  loginInput: {
    height: 48,
    borderWidth: 1,
    borderColor: "#cbd5e1",
    backgroundColor: "#ffffff",
    borderRadius: 12,
    paddingHorizontal: 12,
    fontSize: 15,
    color: "#0f172a",
    marginBottom: 10,
  },
  loginButton: {
    marginTop: 2,
    height: 48,
    borderRadius: 12,
    backgroundColor: "#0f172a",
    justifyContent: "center",
    alignItems: "center",
  },
  loginButtonText: {
    color: "#f8fafc",
    fontSize: 16,
    fontWeight: "800",
  },
  container: {
    flex: 1,
    backgroundColor: "#020617",
  },
  map: {
    flex: 1,
  },
  overlayTop: {
    position: "absolute",
    top: 52,
    left: 16,
    right: 16,
    backgroundColor: "rgba(2, 6, 23, 0.7)",
    borderColor: "rgba(148, 163, 184, 0.35)",
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  title: {
    color: "#f8fafc",
    fontSize: 20,
    fontWeight: "800",
  },
  subtitle: {
    marginTop: 2,
    color: "#a5b4fc",
    fontSize: 13,
    fontWeight: "600",
  },
  panel: {
    position: "absolute",
    left: 14,
    right: 14,
    bottom: 14,
    backgroundColor: "#f8fafc",
    borderRadius: 20,
    padding: 14,
    borderWidth: 1,
    borderColor: "#cbd5e1",
    shadowColor: "#0f172a",
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.12,
    shadowRadius: 14,
    elevation: 6,
  },
  panelTitle: {
    color: "#0f172a",
    fontSize: 16,
    fontWeight: "800",
  },
  helpText: {
    marginTop: 4,
    marginBottom: 8,
    color: "#475569",
    fontSize: 12,
    fontWeight: "500",
  },
  row: {
    marginTop: 10,
    flexDirection: "row",
    gap: 10,
  },
  primaryButton: {
    flex: 1,
    backgroundColor: "#0f172a",
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  primaryButtonText: {
    color: "#f8fafc",
    fontSize: 15,
    fontWeight: "700",
  },
  secondaryButton: {
    flex: 1,
    backgroundColor: "#e2e8f0",
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
  },
  secondaryButtonText: {
    color: "#1e293b",
    fontSize: 15,
    fontWeight: "700",
  },
  logoutButton: {
    marginTop: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#fbcfe8",
    backgroundColor: "#fdf2f8",
    minHeight: 38,
    alignItems: "center",
    justifyContent: "center",
  },
  logoutButtonText: {
    color: "#be185d",
    fontSize: 13,
    fontWeight: "800",
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  separator: {
    marginVertical: 12,
    height: 1,
    backgroundColor: "#e2e8f0",
  },
  queueText: {
    marginTop: 4,
    color: "#475569",
    fontSize: 13,
    fontWeight: "600",
  },
  rideCard: {
    marginTop: 8,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#dbeafe",
    backgroundColor: "#eff6ff",
    padding: 12,
  },
  rideId: {
    color: "#1d4ed8",
    fontSize: 14,
    fontWeight: "800",
    marginBottom: 4,
  },
  rideLine: {
    color: "#0f172a",
    fontSize: 13,
    fontWeight: "600",
    marginBottom: 2,
  },
  declineButton: {
    flex: 1,
    backgroundColor: "#fee2e2",
    borderRadius: 10,
    minHeight: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  declineButtonText: {
    color: "#b91c1c",
    fontSize: 14,
    fontWeight: "800",
  },
  acceptButton: {
    flex: 1,
    backgroundColor: "#dcfce7",
    borderRadius: 10,
    minHeight: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  acceptButtonText: {
    color: "#166534",
    fontSize: 14,
    fontWeight: "800",
  },
  emptyState: {
    marginTop: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e2e8f0",
    backgroundColor: "#f8fafc",
    padding: 12,
  },
  emptyStateText: {
    color: "#64748b",
    fontSize: 13,
    fontWeight: "600",
  },
});
